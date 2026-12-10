import { randomUUID } from 'node:crypto';

import { contextFields, getContext, runWithContext, userSummary } from './context.js';
import { log } from './engine.js';
import { serializeError } from './sanitize.js';

/**
 * Execution tracing helpers: services, business events, external calls and
 * background jobs. Every entry carries the current request / job id.
 */

const elapsedMs = (start) => Math.round(Number(process.hrtime.bigint() - start) / 1e5) / 10;

/** A client mistake (4xx AppError, validation) is a WARN; anything else an ERROR. */
export const isClientError = (error) => {
  const status = error?.statusCode ?? error?.status;
  return Number.isInteger(status) && status >= 400 && status < 500;
};

const errorFields = (error) => {
  const client = isClientError(error);
  // A client error's stack says nothing useful; a server error keeps it all.
  return { level: client ? 'warn' : 'error', error: serializeError(error, { stack: !client }) };
};

/** A business milestone (INFO by default). */
export const logEvent = (event, fields = {}, level = 'info') => log(level, event, fields);

/**
 * Wraps an async function so its start, completion (with duration) or
 * failure (with the error and stack) are logged, tied to the current request.
 *
 *  name     'module.function', e.g. 'cart.purchaseCartItem'
 *  event    business event prefix: entries become <EVENT>_STARTED /
 *           _COMPLETED / _FAILED instead of SERVICE_*
 *  describe (...args) => record identifiers to log (no payloads)
 *  result   (returnValue) => fields about the outcome; return { level } to
 *           raise the completion's level (e.g. an external call that answered
 *           with a failure status)
 *  onResult (returnValue) => void, after success (e.g. set the login identity)
 */
export const traced = (name, fn, { event = null, describe = null, result = null, onResult = null, level = 'info' } = {}) => {
  const [module, operation] = name.includes('.') ? name.split(/\.(.+)/) : ['app', name];
  const prefix = event ?? 'SERVICE';
  const wrapped = async function tracedOperation(...args) {
    const start = process.hrtime.bigint();
    let ids;
    try {
      ids = describe ? describe(...args) : undefined;
    } catch {
      ids = undefined;
    }
    log(level, `${prefix}_STARTED`, { operation: name, module, function: operation, ...(ids ? { ids } : {}) });
    try {
      const value = await fn.apply(this, args);
      let outcome = {};
      try {
        outcome = result ? (result(value) ?? {}) : {};
      } catch {
        outcome = {};
      }
      const { level: outcomeLevel, ...outcomeFields } = outcome;
      try {
        onResult?.(value);
      } catch {
        // Logging side work never affects the result.
      }
      log(outcomeLevel ?? level, `${prefix}_COMPLETED`, {
        operation: name,
        module,
        function: operation,
        durationMs: elapsedMs(start),
        ...(ids ? { ids } : {}),
        ...(Object.keys(outcomeFields).length ? { outcome: outcomeFields } : {}),
      });
      return value;
    } catch (error) {
      const { level: errorLevel, error: serialized } = errorFields(error);
      log(errorLevel, `${prefix}_FAILED`, {
        operation: name,
        module,
        function: operation,
        durationMs: elapsedMs(start),
        ...(ids ? { ids } : {}),
        error: serialized,
      });
      throw error;
    }
  };
  Object.defineProperty(wrapped, 'name', { value: fn.name || operation });
  return wrapped;
};

/** A call to a service outside GOGETFIT (YouTube, OTP provider...). */
export const tracedExternal = (name, fn, options = {}) => traced(name, fn, { event: 'EXTERNAL_CALL', ...options });

/**
 * Runs [fn] as a background job with its own correlation id. The job keeps
 * the originating request's id (and caller) when started from a request.
 * Never rejects unless { rethrow: true }; a failure is logged with its stack.
 *
 *  fn may return { processed } (records handled) for the completion entry.
 */
export const runJob = async (jobName, fn, { rethrow = false, ids = undefined } = {}) => {
  const parent = getContext();
  const parentFields = contextFields(parent);
  const ctx = {
    jobId: `job_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    jobName,
    originRequestId: parent?.requestId ?? parent?.originRequestId ?? undefined,
    user: parent?.req?.user ?? parent?.user ?? undefined,
  };
  return runWithContext(ctx, async () => {
    const start = process.hrtime.bigint();
    const startedAt = new Date().toISOString();
    log('info', 'JOB_STARTED', { job: jobName, ...(ids ? { ids } : {}), ...(parentFields.user ? { originUser: parentFields.user } : {}) });
    try {
      const value = await fn();
      const processed = value && typeof value === 'object' && 'processed' in value ? value.processed : undefined;
      log('info', 'JOB_COMPLETED', {
        job: jobName,
        status: 'success',
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: elapsedMs(start),
        ...(processed !== undefined ? { recordsProcessed: processed } : {}),
        ...(ids ? { ids } : {}),
      });
      return value;
    } catch (error) {
      log('error', 'JOB_FAILED', {
        job: jobName,
        status: 'failed',
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: elapsedMs(start),
        ...(ids ? { ids } : {}),
        error: serializeError(error),
      });
      if (rethrow) throw error;
      return undefined;
    }
  });
};

// ---------------------------------------------------------------------------
// Express router instrumentation: every middleware and controller in the API
// routers is wrapped once, so their execution is logged without touching
// each route file. Each wrapper also re-enters the request's context (body
// parsers resume from stream events, which lose AsyncLocalStorage).
// ---------------------------------------------------------------------------

const AUTH_MIDDLEWARE = new Set(['requireAuth']);

const wrapHandler = (fn, kind) => {
  if (fn.__logInstrumented) return fn;
  const handler = fn.name || 'anonymous';
  const instrumented = function instrumentedHandler(req, res, next) {
    const ctx = req.logContext;
    const invoke = () => {
      const start = process.hrtime.bigint();
      if (kind === 'controller') {
        if (ctx && req.route?.path !== undefined) ctx.route = `${req.baseUrl ?? ''}${req.route.path}`;
        if (ctx) ctx.controller = handler;
        log('info', 'CONTROLLER_STARTED', { handler, route: ctx?.route });
      }
      let settled = false;
      const settle = (error) => {
        if (settled) return;
        settled = true;
        const durationMs = elapsedMs(start);
        if (kind === 'controller') {
          if (error) {
            const { level, error: serialized } = errorFields(error);
            log(level, 'CONTROLLER_FAILED', { handler, route: ctx?.route, durationMs, error: serialized });
          } else {
            log('info', 'CONTROLLER_COMPLETED', { handler, route: ctx?.route, durationMs, statusCode: res.statusCode });
          }
        } else if (!AUTH_MIDDLEWARE.has(handler)) {
          // requireAuth reports itself (AUTH_SUCCESS / AUTH_FAILED).
          if (error) log('debug', 'MIDDLEWARE_REJECTED', { handler, durationMs, errorCode: error?.code, statusCode: error?.statusCode });
          else log('debug', 'MIDDLEWARE_PASSED', { handler, durationMs });
        }
      };
      const wrappedNext = (error) => {
        settle(error && error !== 'route' && error !== 'router' ? error : undefined);
        return next(error);
      };
      let returned;
      try {
        returned = fn(req, res, wrappedNext);
      } catch (error) {
        settle(error);
        throw error;
      }
      if (returned && typeof returned.then === 'function') {
        return returned.then(
          (value) => {
            if (kind === 'controller') settle();
            return value;
          },
          (error) => {
            settle(error);
            throw error;
          },
        );
      }
      if (kind === 'controller' && res.headersSent) settle();
      return returned;
    };
    return ctx ? runWithContext(ctx, invoke) : invoke();
  };
  instrumented.__logInstrumented = true;
  Object.defineProperty(instrumented, 'name', { value: handler });
  return instrumented;
};

const isRouter = (fn) => typeof fn === 'function' && Array.isArray(fn.stack);

/** Wraps every handler under [router] (recursively). Idempotent. */
export const instrumentRouter = (router) => {
  if (!router?.stack) return router;
  for (const layer of router.stack) {
    if (layer.route) {
      const stack = layer.route.stack;
      stack.forEach((routeLayer, index) => {
        // Error handlers (4 arguments) are matched by arity: left untouched.
        if (typeof routeLayer.handle !== 'function' || routeLayer.handle.length === 4) return;
        routeLayer.handle = wrapHandler(routeLayer.handle, index === stack.length - 1 ? 'controller' : 'middleware');
      });
    } else if (isRouter(layer.handle)) {
      instrumentRouter(layer.handle);
    } else if (typeof layer.handle === 'function' && layer.handle.length !== 4) {
      layer.handle = wrapHandler(layer.handle, 'middleware');
    }
  }
  return router;
};

export { userSummary };
