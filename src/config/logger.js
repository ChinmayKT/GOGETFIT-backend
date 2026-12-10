import { inspect } from 'node:util';

import { log } from '../logging/engine.js';
import { serializeError } from '../logging/sanitize.js';

/**
 * The application's original logger API (`logger.info(message, meta)`), kept
 * for every existing call site (API and migration scripts). It now writes
 * through the central logging engine, so these lines land in the same daily
 * file (type APP_LOG) with the current request id and member attached. The
 * console keeps showing the full message and meta, as before.
 */

const write = (level, message, meta) => {
  const text = String(message);
  const fields = { message: text };
  if (meta instanceof Error) fields.error = serializeError(meta);
  else if (meta !== undefined) fields.meta = meta;
  const consoleMessage = meta === undefined ? text : `${text} ${meta instanceof Error ? meta.stack ?? meta.message : inspect(meta, { depth: 4 })}`;
  log(level, 'APP_LOG', fields, { consoleMessage, maxString: 20000 });
};

export const logger = {
  error: (message, meta) => write('error', message, meta),
  warn: (message, meta) => write('warn', message, meta),
  info: (message, meta) => write('info', message, meta),
  debug: (message, meta) => write('debug', message, meta),
  fatal: (message, meta) => write('fatal', message, meta),
};

export default logger;
