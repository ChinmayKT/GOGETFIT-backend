import { _engineState, closeLogging, hostInfo, log, loggingConfig, sweepLogDirectory } from './engine.js';
import { runJob } from './instrument.js';
import { serializeError } from './sanitize.js';

/**
 * GOGETFIT centralised logging - the one import for application code.
 *
 *   log(level, TYPE, fields)       any entry (levels: fatal error warn info debug)
 *   logEvent(EVENT, fields)        business milestone
 *   traced(name, asyncFn, opts)    service start / completion / failure
 *   tracedExternal(name, fn)       third-party call
 *   runJob(name, fn)               background job with its own correlation id
 *
 * All of it lands in <LOG_DIR>/gogetfit-YYYY-MM-DD.log (JSON Lines).
 */

export { log, logError, configureLogging, closeLogging, loggingConfig, isLevelEnabled, sweepLogDirectory } from './engine.js';
export { logEvent, traced, tracedExternal, runJob, instrumentRouter, isClientError } from './instrument.js';
export { setContextUser, getContext, runWithContext, userSummary } from './context.js';
export { sanitize, serializeError, limitSize, shapeOf, REDACTED } from './sanitize.js';
export { requestContext, requestLogger, logApiError, noteAuthenticated, noteAuthFailed, dbContextOf, bodyPolicyFor } from './http.js';
export { registerMongooseLogging, watchMongoConnection } from './mongoose-plugin.js';

/** One retention sweep as a background job (compress past days, delete expired, cap size). */
export const runRetentionSweep = () => {
  const c = loggingConfig();
  if (!c.toFile) return Promise.resolve(undefined);
  return runJob('LOG_RETENTION_SWEEP', async () => {
    const r = await sweepLogDirectory({
      dir: c.dir,
      retentionDays: c.retentionDays,
      compressAfterDays: c.compressAfterDays,
      maxTotalMb: c.maxTotalMb,
      utc: c.utc,
    });
    if (r.errors.length) log('warn', 'LOG_RETENTION_PROBLEM', { errors: r.errors.slice(0, 20) });
    return { processed: r.compressed.length + r.deleted.length, compressed: r.compressed, deleted: r.deleted };
  });
};

/** Startup sweep plus a periodic one (unref'd: never keeps the process alive). */
export const startRetentionSchedule = () => {
  const s = _engineState();
  if (!s.config.toFile || s.sweepTimer) return;
  runRetentionSweep();
  s.sweepTimer = setInterval(() => runRetentionSweep(), s.config.sweepIntervalMinutes * 60_000);
  s.sweepTimer.unref?.();
};

/** The logging facts worth having at the top of a run. */
export const describeLogging = () => {
  const c = loggingConfig();
  const s = _engineState();
  return {
    level: c.level,
    toFile: c.toFile && !s.fileError,
    dir: c.toFile ? c.dir : undefined,
    fileError: s.fileError ? s.fileError.message : undefined,
    retentionDays: c.retentionDays,
    slowApiMs: c.slowApiMs,
    verySlowApiMs: c.verySlowApiMs,
    ...hostInfo(),
  };
};

let processHandlersInstalled = false;

/**
 * Process-level failures. An uncaught exception or unhandled rejection leaves
 * the process in an unknown state: it is logged as FATAL (with its stack),
 * the log is flushed, and the process exits non-zero so the process manager
 * restarts a clean instance.
 *  onFatal: async cleanup before exit (e.g. close the server and database).
 */
export const installProcessHandlers = ({ onFatal = async () => {} } = {}) => {
  if (processHandlersInstalled) return;
  processHandlersInstalled = true;
  let exiting = false;
  const die = async (type, error) => {
    log('fatal', type, { error: serializeError(error instanceof Error ? error : new Error(String(error))) });
    if (exiting) return;
    exiting = true;
    try {
      await Promise.race([onFatal(), new Promise((r) => setTimeout(r, 5000).unref?.())]);
    } catch {
      // Exiting anyway.
    }
    log('fatal', 'APP_EXIT_AFTER_FATAL', { exitCode: 1 });
    await closeLogging();
    process.exit(1);
  };
  process.on('uncaughtException', (error) => {
    die('UNCAUGHT_EXCEPTION', error);
  });
  process.on('unhandledRejection', (reason) => {
    die('UNHANDLED_REJECTION', reason);
  });
  process.on('warning', (warning) => log('warn', 'PROCESS_WARNING', { warning: serializeError(warning, { stack: false }) }));
};
