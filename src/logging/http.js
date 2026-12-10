import { randomUUID } from 'node:crypto';

import { runWithContext } from './context.js';
import { log, loggingConfig } from './engine.js';
import { isClientError } from './instrument.js';
import { limitSize, serializeError, shapeOf } from './sanitize.js';

/**
 * Automatic API logging. Per request:
 *
 *   API_REQUEST   method, endpoint, query, sanitised payload, client info and
 *                 the authenticated member (written once requireAuth has
 *                 verified them; at once for requests without a token)
 *   ...           every other entry of the request carries its requestId
 *   API_ERROR     (handled errors) original error, stack, payload, duration
 *   API_RESPONSE  exactly one: status, duration, size, outcome, the actual body
 *   API_SLOW      when the whole request crossed the slow thresholds
 *
 * Responses are captured from res.send (what res.json uses), so API
 * contracts are untouched. Files, streams and binary bodies are never
 * buffered or logged - only their size.
 */

// Member health and fitness data: request and response bodies are logged as
// shape (keys and value types), never values. Errors are logged in full.
const HEALTH_PATH = /\/(body-metrics|weekly-updates|questionnaires?|daily-updates|food-log|graph-stats|streak-calendar|fitness-profile)(\/|$)/;
const PROFILE_PATH = /^\/api\/(users\/me|users\/me\/profile|auth\/verify-otp|admin\/users\/[^/]+)\/?$/;

export const bodyPolicyFor = (path) => {
  if (HEALTH_PATH.test(path)) return { request: 'shape', response: 'shape' };
  if (PROFILE_PATH.test(path)) return { request: 'full', response: 'shape' };
  return { request: 'full', response: 'full' };
};

// Headers worth having; never authorization or cookies.
const SAFE_HEADERS = ['user-agent', 'content-type', 'content-length', 'x-app-version', 'x-app-platform', 'x-platform', 'x-app-build', 'x-device-model', 'x-forwarded-for'];

const pickHeaders = (req) => {
  const out = {};
  for (const name of SAFE_HEADERS) {
    const v = req.headers[name];
    if (v !== undefined) out[name] = String(v).slice(0, 300);
  }
  return out;
};

const clientOf = (req) => {
  const ua = req.headers['user-agent'] ?? '';
  let platform = req.headers['x-app-platform'] ?? req.headers['x-platform'] ?? null;
  if (!platform) {
    if (/android/i.test(ua)) platform = 'android';
    else if (/iphone|ipad|ios|darwin/i.test(ua)) platform = 'ios';
    else if (/dart/i.test(ua)) platform = 'mobile-app';
    else if (/mozilla/i.test(ua)) platform = 'browser';
  }
  return { platform, appVersion: req.headers['x-app-version'] ?? null, userAgent: ua ? ua.slice(0, 300) : null, ip: req.ip };
};

const pathOf = (req) => (req.originalUrl ?? req.url ?? '').split('?')[0];

const isJsonType = (type) => /\bjson\b/i.test(String(type ?? ''));

const contentLength = (req) => {
  const n = Number(req.headers['content-length']);
  return Number.isFinite(n) ? n : null;
};

/** The request payload as it may be logged. */
const payloadOf = (req, mode) => {
  const type = req.headers['content-type'] ?? '';
  if (/multipart\//i.test(type)) return { _multipart: true, contentType: type, bytes: contentLength(req) };
  const body = req.body;
  if (body === undefined) {
    const bytes = contentLength(req);
    if (!bytes) return undefined;
    // Not parsed (yet): an upload read by its route, or a type nothing parses.
    return isJsonType(type) ? { _notParsed: true, bytes } : { _binary: true, contentType: type, bytes };
  }
  if (Buffer.isBuffer(body)) return { _binary: true, contentType: type, bytes: body.length };
  if (mode === 'shape') return { _shapeOnly: true, shape: shapeOf(body) };
  return limitSize(body, loggingConfig().maxBodyBytes, { maxString: loggingConfig().maxStringLength });
};

/** The actual response body as it may be logged. */
const responseBodyOf = (captured, mode) => {
  if (!captured) return undefined;
  if (captured.binary) return { _binary: true, contentType: captured.type, bytes: captured.bytes };
  if (!loggingConfig().logResponseBodies) return undefined;
  let value = captured.text;
  if (isJsonType(captured.type)) {
    try {
      value = JSON.parse(captured.text);
    } catch {
      // Logged as text.
    }
  } else if (captured.bytes > loggingConfig().maxBodyBytes) {
    return { _truncated: true, contentType: captured.type, originalBytes: captured.bytes, preview: captured.text.slice(0, 500) };
  }
  if (mode === 'shape' && value && typeof value === 'object') {
    const { data, ...rest } = value;
    return limitSize({ ...rest, ...(data !== undefined ? { data: { _shapeOnly: true, shape: shapeOf(data) } } : {}) }, loggingConfig().maxBodyBytes);
  }
  return limitSize(value, loggingConfig().maxBodyBytes, { maxString: loggingConfig().maxStringLength });
};

const elapsedMs = (ctx) => Math.round(Number(process.hrtime.bigint() - ctx.startedAt) / 1e5) / 10;

const isQuietPath = (path) => path === '/health' || path === '/favicon.ico';

/** Writes API_REQUEST once, with whatever identity is verified by now. */
export const logRequestReceived = (req) => {
  try {
    writeRequestReceived(req);
  } catch {
    // Never affects the request.
  }
};

const writeRequestReceived = (req) => {
  const ctx = req.logContext;
  if (!ctx || ctx.requestLogged) return;
  ctx.requestLogged = true;
  const path = pathOf(req);
  if (ctx.staticFile) return;
  log(
    isQuietPath(path) ? 'debug' : 'info',
    'API_REQUEST',
    {
      request: {
        method: req.method,
        endpoint: path,
        query: limitSize(req.query ?? {}, 4096),
        payload: payloadOf(req, bodyPolicyFor(path).request),
        receivedAt: ctx.startedAtIso,
        headers: pickHeaders(req),
      },
      client: clientOf(req),
      authenticated: Boolean(req.user),
    },
    { ctx },
  );
};

/**
 * First middleware: request id (a well-formed incoming X-Request-Id is kept,
 * otherwise a new one), timing, response capture and the one final entry.
 */
export const requestContext = (req, res, next) => {
  const incoming = req.headers['x-request-id'];
  const requestId =
    typeof incoming === 'string' && /^[A-Za-z0-9._:-]{8,100}$/.test(incoming)
      ? incoming
      : `req_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const ctx = {
    requestId,
    req,
    startedAt: process.hrtime.bigint(),
    startedAtIso: new Date().toISOString(),
    requestLogged: false,
    responseLogged: false,
    captured: null,
    db: { ops: 0, writes: 0, ms: 0 },
  };
  req.logContext = ctx;
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const originalSend = res.send;
  res.send = function captureSend(body) {
    if (!ctx.captured) {
      try {
        const type = String(this.get('Content-Type') ?? '');
        if (Buffer.isBuffer(body) || ArrayBuffer.isView(body)) {
          ctx.captured = { binary: true, type, bytes: body.byteLength ?? body.length };
        } else if (typeof body === 'string') {
          ctx.captured = { text: body, type, bytes: Buffer.byteLength(body) };
        } else if (body !== undefined && body !== null && typeof body === 'object') {
          // res.send(object) goes on to res.json -> res.send(string): the string is captured then.
        } else if (body !== undefined && body !== null) {
          ctx.captured = { text: String(body), type, bytes: Buffer.byteLength(String(body)) };
        }
      } catch {
        // Capture is best effort; the response itself is never affected.
      }
    }
    return originalSend.call(this, body);
  };

  res.once('finish', () => logResponse(req, res, false));
  res.once('close', () => logResponse(req, res, !res.writableFinished));
  runWithContext(ctx, next);
};

/** After the body parsers: API_REQUEST now, unless a token still has to be verified. */
export const requestLogger = (req, res, next) => {
  const ctx = req.logContext;
  if (ctx) {
    const path = pathOf(req);
    if (path.startsWith('/uploads/')) ctx.staticFile = true;
    // With a bearer token the entry waits for requireAuth, so it names the
    // verified member; without one there is nobody to wait for.
    if (!req.headers.authorization) logRequestReceived(req);
    return runWithContext(ctx, next);
  }
  return next();
};

const logResponse = (req, res, aborted) => {
  const ctx = req.logContext;
  if (!ctx || ctx.responseLogged) return;
  ctx.responseLogged = true;
  try {
    const durationMs = elapsedMs(ctx);
    const path = pathOf(req);
    const statusCode = res.statusCode;
    if (ctx.staticFile) {
      log(statusCode >= 400 ? 'warn' : 'debug', 'STATIC_FILE', { endpoint: path, statusCode, durationMs, aborted }, { ctx });
      return;
    }
    logRequestReceived(req);
    const outcome = aborted ? 'aborted' : statusCode >= 500 ? 'server_error' : statusCode >= 400 ? 'client_error' : 'success';
    const level = isQuietPath(path) && statusCode < 400 ? 'debug' : statusCode >= 500 ? 'error' : statusCode >= 400 || aborted ? 'warn' : 'info';
    const contentLengthHeader = Number(res.getHeader('content-length'));
    const api = { method: req.method, endpoint: path, route: ctx.route, controller: ctx.controller };
    log(
      level,
      'API_RESPONSE',
      {
        message: `${req.method} ${path} ${statusCode} ${durationMs}ms`,
        request: api,
        response: {
          statusCode,
          durationMs,
          bytes: ctx.captured?.bytes ?? (Number.isFinite(contentLengthHeader) ? contentLengthHeader : null),
          outcome,
          ...(aborted ? { aborted: true } : {}),
          body: responseBodyOf(ctx.captured, bodyPolicyFor(path).response),
        },
        db: { ...ctx.db, ms: Math.round(ctx.db.ms) },
      },
      { ctx },
    );
    const { slowApiMs, verySlowApiMs } = loggingConfig();
    if (durationMs >= verySlowApiMs) {
      const memory = process.memoryUsage();
      log(
        'warn',
        'API_VERY_SLOW',
        {
          message: `${req.method} ${path} took ${durationMs}ms (over ${verySlowApiMs}ms)`,
          request: { ...api, query: limitSize(req.query ?? {}, 2048), payloadBytes: contentLength(req) },
          response: { statusCode, durationMs },
          thresholdMs: verySlowApiMs,
          db: { ...ctx.db, ms: Math.round(ctx.db.ms) },
          process: { rssMb: Math.round(memory.rss / 1048576), heapUsedMb: Math.round(memory.heapUsed / 1048576), uptimeSeconds: Math.round(process.uptime()) },
        },
        { ctx },
      );
    } else if (durationMs >= slowApiMs) {
      log('warn', 'API_SLOW', { message: `${req.method} ${path} took ${durationMs}ms`, request: api, response: { statusCode, durationMs }, thresholdMs: slowApiMs }, { ctx });
    }
  } catch {
    // Never let logging affect a finished response.
  }
};

/**
 * The error handler's report of a handled error: the ORIGINAL error with its
 * stack (5xx) or its code and message (4xx), the sanitised payload, the
 * member and the duration so far. Auth refusals also get their own entry.
 */
export const logApiError = (req, error, { statusCode, code }) => {
  const ctx = req.logContext;
  try {
    logRequestReceived(req);
    const path = pathOf(req);
    const server = statusCode >= 500;
    const fields = {
      message: `${req.method} ${path} -> ${statusCode} ${code}`,
      api: { method: req.method, endpoint: path, route: ctx?.route, controller: ctx?.controller, statusCode, errorCode: code, durationMs: ctx ? elapsedMs(ctx) : undefined },
      requestPayload: payloadOf(req, bodyPolicyFor(path).request),
      error: serializeError(error, { stack: server || !isClientError(error) }),
    };
    const db = dbContextOf(error);
    if (db) fields.db = db;
    log(server ? 'error' : 'warn', server ? 'API_ERROR' : 'API_CLIENT_ERROR', fields, { ctx });
    if (statusCode === 401 && !ctx?.authFailureLogged) log('warn', 'AUTH_UNAUTHORIZED', { endpoint: path, errorCode: code, reason: error?.details?.reason ?? error?.message }, { ctx });
    if (statusCode === 403) log('warn', 'AUTH_FORBIDDEN', { endpoint: path, errorCode: code }, { ctx });
  } catch {
    // Logging must not change the error response.
  }
};

const MONGO_ERROR = /^Mongo|^Mongoose|ValidationError|CastError|VersionError|DocumentNotFoundError|ParallelSaveError|DivergentArrayError|StrictModeError/;

/** Database context of an error, when it is one. */
export const dbContextOf = (error) => {
  if (!error || typeof error !== 'object') return null;
  const name = error.name ?? '';
  const isDb = MONGO_ERROR.test(name) || error.code === 11000 || Boolean(error.errorLabelSet);
  if (!isDb) return null;
  const out = { errorName: name };
  if (error.code !== undefined) out.code = error.code;
  if (error.codeName) out.codeName = error.codeName;
  if (error.code === 11000) out.kind = 'duplicate_key';
  else if (/Timeout|ServerSelection/i.test(name) || /timed out/i.test(error.message ?? '')) out.kind = 'timeout';
  else if (/WaitQueue|PoolClear/i.test(name)) out.kind = 'pool_exhausted';
  else if (/Network/i.test(name)) out.kind = 'network';
  else if (/Validation|Cast/i.test(name)) out.kind = 'validation';
  if (error.keyPattern) out.keyPattern = Object.keys(error.keyPattern);
  if (error.model?.modelName) out.model = error.model.modelName;
  if (error.collection?.name) out.collection = error.collection.name;
  if (error.path) out.path = error.path;
  return out;
};

/** requireAuth verified the token and loaded the member. */
export const noteAuthenticated = (req) => {
  logRequestReceived(req);
  try {
    log('info', 'AUTH_SUCCESS', { method: req.auth?.legacy ? 'legacy-token' : 'session-token', sessionId: req.auth?.sessionId ?? undefined }, { ctx: req.logContext });
  } catch {
    // Never affects the request.
  }
};

/** requireAuth refused the request (missing / invalid / revoked token...). */
export const noteAuthFailed = (req, error) => {
  logRequestReceived(req);
  try {
    if (req.logContext) req.logContext.authFailureLogged = true;
    log('warn', 'AUTH_FAILED', { endpoint: pathOf(req), errorCode: error?.code, reason: error?.details?.reason ?? error?.message }, { ctx: req.logContext });
  } catch {
    // Never affects the request.
  }
};
