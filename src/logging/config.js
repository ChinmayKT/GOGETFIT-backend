import os from 'node:os';
import path from 'node:path';

/**
 * Logging configuration, read from the environment once per (re)configure.
 *
 * Everything goes to ONE combined daily file: <LOG_DIR>/gogetfit-YYYY-MM-DD.log
 * (JSON Lines). LOG_DIR must sit outside the deployment folder in production
 * so a redeploy can never overwrite or delete the logs.
 */

const bool = (value, fallback) => {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
};

const int = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

const LEVEL_NAMES = ['fatal', 'error', 'warn', 'info', 'debug'];
const level = (value, fallback) => {
  const v = String(value ?? '').toLowerCase();
  return LEVEL_NAMES.includes(v) ? v : fallback;
};

/** node --test runs each file in a child process with NODE_TEST_CONTEXT set. */
export const isTestRun = () => Boolean(process.env.NODE_TEST_CONTEXT);

/**
 * Where the daily files go when LOG_DIR is not set: on Windows (the
 * production server) C:\GOGETFIT\Logs for production and
 * C:\GOGETFIT\Logs\<env> otherwise; elsewhere ~/gogetfit-logs/<env>.
 * Never inside the backend folder.
 */
export const defaultLogDir = (nodeEnv = process.env.NODE_ENV || 'development') => {
  if (process.platform === 'win32') {
    return nodeEnv === 'production' ? 'C:\\GOGETFIT\\Logs' : `C:\\GOGETFIT\\Logs\\${nodeEnv}`;
  }
  return path.join(os.homedir(), 'gogetfit-logs', nodeEnv);
};

export const loadLoggingConfig = (overrides = {}) => {
  const e = process.env;
  const nodeEnv = e.NODE_ENV || 'development';
  const testing = isTestRun();
  return {
    env: nodeEnv,
    // Most detailed level written. DEBUG adds middleware steps, every DB write
    // detail and slow-read diagnostics.
    level: level(e.LOG_LEVEL, 'info'),
    toFile: bool(e.LOG_TO_FILE, !testing),
    dir: e.LOG_DIR || defaultLogDir(nodeEnv),
    // Daily file date in UTC instead of the server's local time zone.
    utc: bool(e.LOG_FILE_UTC, false),
    console: bool(e.LOG_CONSOLE, !testing),
    consoleLevel: level(e.LOG_CONSOLE_LEVEL, 'info'),

    // One file holds every category, so retention is the longest any category
    // needs (important business events: 90 days). Older days are gzipped.
    retentionDays: Math.max(1, int(e.LOG_RETENTION_DAYS, 90)),
    compressAfterDays: Math.max(1, int(e.LOG_COMPRESS_AFTER_DAYS, 1)),
    // Hard cap on the whole folder; the oldest archives go first, never today's file.
    maxTotalMb: Math.max(50, int(e.LOG_MAX_TOTAL_MB, 20480)),
    // Optional per-day size split (e.g. 500m): the day then continues in
    // gogetfit-YYYY-MM-DD.log.1, .2 ... Off by default - one file per day.
    maxFileSize: e.LOG_MAX_FILE_SIZE || null,
    sweepIntervalMinutes: Math.max(5, int(e.LOG_SWEEP_INTERVAL_MINUTES, 60)),
    // Unwritten log bytes held in memory before new entries are dropped.
    maxBufferBytes: Math.max(1024 * 1024, int(e.LOG_MAX_BUFFER_BYTES, 16 * 1024 * 1024)),

    // Request payload / response body capture.
    maxBodyBytes: Math.max(512, int(e.LOG_MAX_BODY_BYTES, 16 * 1024)),
    maxStringLength: Math.max(64, int(e.LOG_MAX_STRING_LENGTH, 2000)),
    logResponseBodies: bool(e.LOG_RESPONSE_BODIES, true),

    // Whole-API duration thresholds.
    slowApiMs: Math.max(1, int(e.LOG_SLOW_API_MS, 2000)),
    verySlowApiMs: Math.max(1, int(e.LOG_VERY_SLOW_API_MS, 5000)),
    // A single MongoDB operation slower than this is a WARN.
    slowDbMs: Math.max(1, int(e.LOG_SLOW_DB_MS, 1000)),
    // Successful MongoDB writes: INFO lines (reads are only counted).
    logDbWrites: bool(e.LOG_DB_WRITES, true),

    ...overrides,
  };
};

export default loadLoggingConfig;
