import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

import winston from 'winston';
import DailyRotateFile from 'winston-daily-rotate-file';

import { loadLoggingConfig } from './config.js';
import { contextFields } from './context.js';
import { safeStringify, sanitize, serializeError } from './sanitize.js';

/**
 * The central log engine: every module writes through `log()`.
 *
 * One JSON object per line, all categories in ONE daily file
 * (gogetfit-YYYY-MM-DD.log, winston-daily-rotate-file). Logging never throws
 * into the caller: a failed write is reported on stderr (at most once a
 * minute) and the application carries on.
 */

export const LEVELS = { fatal: 0, error: 1, warn: 2, info: 3, debug: 4 };
const CONSOLE_COLORS = { fatal: '\x1b[35m', error: '\x1b[31m', warn: '\x1b[33m', info: '\x1b[32m', debug: '\x1b[90m' };
const RESET = '\x1b[0m';
export const FILE_PATTERN = /^gogetfit-(\d{4}-\d{2}-\d{2})\.log(\.\d+)?(\.gz)?$/;

let state = null;
let lastInternalReport = 0;
let droppedEntries = 0;

/** Problems inside logging itself: stderr only, rate limited, never recursive. */
const reportInternal = (message, error) => {
  const now = Date.now();
  if (now - lastInternalReport < 60_000) return;
  lastInternalReport = now;
  try {
    process.stderr.write(`${new Date().toISOString()} [logging] ${message}: ${error?.message ?? error ?? ''}\n`);
  } catch {
    // Nothing left to report to.
  }
};

const fileFormat = winston.format.printf((info) => info.line);
const consoleFormat = winston.format.printf((info) => info.consoleLine);

const consoleLineOf = (entry, tty) => {
  const parts = [entry.timestamp, entry.level, entry.type];
  if (entry.message) parts.push(entry.message);
  if (entry.requestId) parts.push(`[${entry.requestId}]`);
  if (entry.jobId) parts.push(`[${entry.jobId}]`);
  if (entry.user?.phone) parts.push(`user=${entry.user.phone}`);
  if (entry.error?.message && !String(entry.message ?? '').includes(entry.error.message)) parts.push(`- ${entry.error.message}`);
  const line = parts.join(' ');
  const lower = entry.level.toLowerCase();
  const withStack = entry.error?.stack && LEVELS[lower] <= LEVELS.error ? `${line}\n${entry.error.stack}` : line;
  return tty ? `${CONSOLE_COLORS[lower] ?? ''}${withStack}${RESET}` : withStack;
};

const createFileTransport = (config) => {
  fs.mkdirSync(config.dir, { recursive: true, mode: 0o750 });
  fs.accessSync(config.dir, fs.constants.W_OK);
  const transport = new DailyRotateFile({
    dirname: config.dir,
    filename: 'gogetfit-%DATE%.log',
    datePattern: 'YYYY-MM-DD',
    utc: config.utc,
    // Optional: past this size a day continues in gogetfit-YYYY-MM-DD.log.1 ...
    // Off by default, so each day is exactly one gogetfit-YYYY-MM-DD.log.
    maxSize: config.maxFileSize || null,
    // Compression and retention are done by our own sweeper (works for files
    // left by earlier runs too, and never touches the active file).
    maxFiles: null,
    zippedArchive: false,
    auditFile: path.join(config.dir, '.gogetfit-log-audit.json'),
    options: { flags: 'a', mode: 0o640 },
    format: fileFormat,
    level: config.level,
  });
  // The rotator's stream errors are not forwarded by the transport; left
  // unhandled they would crash the process.
  const onError = (error) => {
    reportInternal('log file write failed', error);
    if (state && state.fileTransport === transport) state.fileFailedAt = Date.now();
  };
  transport.on('error', onError);
  transport.logStream?.on?.('error', onError);
  return transport;
};

const build = (config) => {
  const transports = [];
  let fileTransport = null;
  let fileError = null;
  if (config.toFile) {
    try {
      fileTransport = createFileTransport(config);
      transports.push(fileTransport);
    } catch (error) {
      fileError = error;
      reportInternal(`cannot write logs to ${config.dir}; continuing without the log file`, error);
    }
  }
  const tty = Boolean(process.stdout.isTTY);
  if (config.console) {
    transports.push(
      new winston.transports.Console({
        level: config.consoleLevel,
        format: consoleFormat,
        stderrLevels: ['fatal', 'error', 'warn'],
      }),
    );
  }
  const logger = winston.createLogger({
    levels: LEVELS,
    level: config.level,
    transports,
    exitOnError: false,
    silent: transports.length === 0,
  });
  logger.on('error', (error) => reportInternal('logger error', error));
  return { config, logger, fileTransport, fileError, fileFailedAt: null, tty, sweepTimer: null };
};

const ensure = () => {
  if (!state) state = build(loadLoggingConfig());
  return state;
};

/** The file transport stopped writing (disk full, permissions): retry once a minute. */
const maybeRecoverFile = (s) => {
  if (!s.fileFailedAt || Date.now() - s.fileFailedAt < 60_000) return;
  s.fileFailedAt = null;
  try {
    const replacement = createFileTransport(s.config);
    if (s.fileTransport) {
      s.logger.remove(s.fileTransport);
      try {
        s.fileTransport.close();
      } catch {
        // Already broken.
      }
    }
    s.fileTransport = replacement;
    s.logger.add(replacement);
  } catch (error) {
    s.fileFailedAt = Date.now();
    reportInternal('log file still unavailable', error);
  }
};

const bufferFull = (s) => {
  const pending = s.fileTransport?.logStream?.writableLength ?? 0;
  return pending > s.config.maxBufferBytes;
};

/**
 * Writes one entry. [fields] are sanitised (secrets redacted, health objects
 * reduced to shape, long values truncated) before they are written.
 *  options.ctx: an explicit context (e.g. from a response 'finish' handler).
 */
export const log = (level, type, fields = {}, { ctx, consoleMessage, maxString } = {}) => {
  try {
    const s = ensure();
    if (LEVELS[level] === undefined || LEVELS[level] > LEVELS[s.config.level]) return;
    maybeRecoverFile(s);
    if (bufferFull(s)) {
      droppedEntries += 1;
      return;
    }
    const entry = {
      timestamp: new Date().toISOString(),
      level: level.toUpperCase(),
      type,
      ...contextFields(ctx),
      ...sanitize(fields, { maxString: maxString ?? s.config.maxStringLength }),
    };
    if (droppedEntries > 0) {
      entry.droppedBeforeThis = droppedEntries;
      droppedEntries = 0;
    }
    entry.env = s.config.env;
    entry.pid = process.pid;
    const consoleEntry = consoleMessage === undefined ? entry : { ...entry, message: consoleMessage };
    s.logger.log({ level, message: '', line: safeStringify(entry), consoleLine: consoleLineOf(consoleEntry, s.tty) });
  } catch (error) {
    reportInternal('log call failed', error);
  }
};

export const isLevelEnabled = (level) => {
  const s = ensure();
  return LEVELS[level] <= LEVELS[s.config.level];
};

export const loggingConfig = () => ensure().config;

/** Rebuilds the engine (tests, or a changed environment). Returns the new config. */
export const configureLogging = async (overrides = {}) => {
  await closeLogging();
  state = build(loadLoggingConfig(overrides));
  return state.config;
};

/** Flushes and closes the file; safe to call more than once. */
export const closeLogging = async ({ timeoutMs = 3000 } = {}) => {
  const s = state;
  if (!s) return;
  state = null;
  if (s.sweepTimer) clearInterval(s.sweepTimer);
  const withTimeout = (promise) =>
    Promise.race([
      promise,
      new Promise((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  try {
    // 1. Every queued entry reaches the transports.
    await withTimeout(
      new Promise((resolve) => {
        s.logger.once('finish', resolve);
        s.logger.end();
      }),
    );
    // 2. The file stream writes its buffer to disk and closes the handle.
    const stream = s.fileTransport?.logStream;
    if (stream && typeof stream.end === 'function') {
      await withTimeout(
        new Promise((resolve) => {
          stream.once?.('close', resolve);
          stream.end(() => setImmediate(resolve));
        }),
      );
    }
  } catch (error) {
    reportInternal('closing the log failed', error);
  }
};

export const logError = (level, type, error, fields = {}) => log(level, type, { ...fields, error: serializeError(error) });

// ---------------------------------------------------------------------------
// Retention: compress past days, delete expired days, cap the folder size.
// ---------------------------------------------------------------------------

const dayKey = (date, utc) => {
  const d = utc ? date.toISOString().slice(0, 10) : null;
  if (d) return d;
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

const gzipFile = async (file) => {
  const target = `${file}.gz`;
  const temp = `${target}.tmp`;
  await pipeline(fs.createReadStream(file), zlib.createGzip(), fs.createWriteStream(temp, { mode: 0o640 }));
  await fs.promises.rename(temp, target);
  await fs.promises.unlink(file);
  return target;
};

/**
 * One sweep of the log folder. Today's file (and anything dated later) is
 * never touched. Returns what it did.
 */
export const sweepLogDirectory = async ({
  dir,
  retentionDays,
  compressAfterDays = 1,
  maxTotalMb = Infinity,
  utc = false,
  now = new Date(),
} = {}) => {
  const result = { compressed: [], deleted: [], kept: 0, errors: [] };
  let names;
  try {
    names = await fs.promises.readdir(dir);
  } catch (error) {
    if (error.code !== 'ENOENT') result.errors.push({ file: dir, message: error.message });
    return result;
  }
  const today = dayKey(now, utc);
  const daysAgo = (key) => Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${key}T00:00:00Z`)) / 86_400_000);

  const entries = [];
  for (const name of names) {
    const m = FILE_PATTERN.exec(name);
    if (!m) continue;
    const [, key, , gz] = m;
    if (key >= today) continue; // the active day, never touched
    const file = path.join(dir, name);
    const age = daysAgo(key);
    try {
      if (age > retentionDays) {
        await fs.promises.unlink(file);
        result.deleted.push(name);
        continue;
      }
      if (!gz && age >= compressAfterDays) {
        const target = await gzipFile(file);
        result.compressed.push(name);
        const stat = await fs.promises.stat(target);
        entries.push({ name: path.basename(target), file: target, key, size: stat.size });
        continue;
      }
      const stat = await fs.promises.stat(file);
      entries.push({ name, file, key, size: stat.size });
    } catch (error) {
      result.errors.push({ file: name, message: error.message });
    }
  }

  // Size cap over the whole folder (today's file counts but is never deleted).
  if (Number.isFinite(maxTotalMb)) {
    let todayBytes = 0;
    for (const name of names) {
      const m = FILE_PATTERN.exec(name);
      if (m && m[1] >= today) {
        try {
          todayBytes += (await fs.promises.stat(path.join(dir, name))).size;
        } catch {
          // Rotated away meanwhile.
        }
      }
    }
    let total = todayBytes + entries.reduce((n, e) => n + e.size, 0);
    const cap = maxTotalMb * 1024 * 1024;
    entries.sort((a, b) => (a.key === b.key ? a.name.localeCompare(b.name) : a.key < b.key ? -1 : 1));
    while (total > cap && entries.length) {
      const oldest = entries.shift();
      try {
        await fs.promises.unlink(oldest.file);
        result.deleted.push(oldest.name);
        total -= oldest.size;
      } catch (error) {
        result.errors.push({ file: oldest.name, message: error.message });
      }
    }
  }
  result.kept = entries.length;
  return result;
};

export const hostInfo = () => ({ hostname: os.hostname(), platform: process.platform, node: process.version });

/** Internal: lets the instrumentation module attach the periodic sweep. */
export const _engineState = () => ensure();
