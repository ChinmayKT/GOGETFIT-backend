/**
 * Central sanitisation: everything passes through here before it reaches the
 * log file.
 *
 *  - secrets (passwords, OTPs, tokens, authorization, cookies, API keys,
 *    card / bank credentials) are replaced by "[REDACTED]" wherever the key
 *    appears, at any depth;
 *  - health data objects (fitness profile, medical conditions...) are
 *    reduced to their shape (keys and types, no values);
 *  - binary data is replaced by its size; circular references are cut;
 *  - long strings, large arrays and oversized bodies are truncated and
 *    clearly marked.
 */

export const REDACTED = '[REDACTED]';

// Compared after lower-casing and removing everything but letters and digits.
const SECRET_KEYS = new Set([
  'password', 'newpassword', 'currentpassword', 'oldpassword', 'confirmpassword',
  'otp', 'devotp', 'otphash', 'otpcode', 'codehash',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'sessiontoken', 'jwt', 'bearer',
  'authorization', 'proxyauthorization', 'cookie', 'cookies', 'setcookie',
  'secret', 'clientsecret', 'apikey', 'apisecret', 'privatekey', 'secretkey',
  'cardnumber', 'cardno', 'card', 'cvv', 'cvc', 'cvv2', 'expiry', 'expirydate', 'pin', 'upipin', 'mpin',
  'accountnumber', 'bankaccount', 'bankaccountnumber', 'ifsc', 'ifsccode', 'netbankingpassword',
  'passwordhash', 'hash', 'signature', 'razorpaysignature',
  'mongouri', 'mongodburi', 'connectionstring', 'databaseurl', 'bootstrapsecret',
]);
const SECRET_SUFFIXES = ['password', 'token', 'secret', 'apikey', 'privatekey'];

// Member health data: kept as shape only, wherever it appears.
const HEALTH_KEYS = new Set([
  'fitnessprofile', 'medicalconditions', 'healthconditions', 'medicalhistory', 'injuries',
  'medications', 'allergies', 'bodymeasurements', 'measurements', 'answers', 'questionanswers',
]);

const normalizeKey = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, '');

export const isSecretKey = (key) => {
  const n = normalizeKey(key);
  return SECRET_KEYS.has(n) || SECRET_SUFFIXES.some((s) => n.endsWith(s));
};

export const isHealthKey = (key) => HEALTH_KEYS.has(normalizeKey(key));

const isBinary = (value) =>
  (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer;

const byteLengthOf = (value) => (value instanceof ArrayBuffer ? value.byteLength : value.byteLength ?? value.length ?? 0);

const MAX_DEPTH = 8;
const MAX_ARRAY = 50;
const MAX_KEYS = 100;

/** An error as plain data: name, message, code, stack and its cause chain. */
export const serializeError = (error, { stack = true, depth = 0 } = {}) => {
  if (error === null || error === undefined) return null;
  if (typeof error !== 'object') return { message: String(error) };
  const out = {
    name: error.name ?? error.constructor?.name ?? 'Error',
    message: error.message ?? String(error),
  };
  for (const key of ['code', 'codeName', 'statusCode', 'status', 'type', 'errno', 'syscall', 'reason']) {
    const v = error[key];
    if (v !== undefined && v !== null && (typeof v !== 'object' || key === 'reason')) out[key] = typeof v === 'object' ? String(v?.message ?? v) : v;
  }
  if (Array.isArray(error.errorLabels) && error.errorLabels.length) out.errorLabels = [...error.errorLabels];
  else if (error.errorLabelSet instanceof Set && error.errorLabelSet.size) out.errorLabels = [...error.errorLabelSet];
  if (error.keyPattern) out.keyPattern = Object.keys(error.keyPattern);
  if (error.errors && typeof error.errors === 'object' && !Array.isArray(error.errors)) {
    out.fieldErrors = Object.keys(error.errors).slice(0, 20);
  }
  if (error.details !== undefined) out.details = sanitize(error.details, { maxString: 500 });
  if (stack && error.stack) out.stack = String(error.stack);
  if (error.cause && depth < 3) out.cause = serializeError(error.cause, { stack, depth: depth + 1 });
  return out;
};

/** Keys and value types only - never the values. */
export const shapeOf = (value, depth = 0) => {
  if (value === null || value === undefined) return value === null ? 'null' : 'undefined';
  if (isBinary(value)) return `binary(${byteLengthOf(value)} bytes)`;
  if (Array.isArray(value)) {
    if (!value.length) return 'array(0)';
    return depth >= 3 ? `array(${value.length})` : { [`array(${value.length})`]: shapeOf(value[0], depth + 1) };
  }
  if (value instanceof Date) return 'date';
  if (typeof value === 'object') {
    if (typeof value.toHexString === 'function') return 'objectId';
    if (depth >= 3) return 'object';
    const out = {};
    for (const key of Object.keys(value).slice(0, MAX_KEYS)) {
      out[key] = isSecretKey(key) ? REDACTED : shapeOf(value[key], depth + 1);
    }
    return out;
  }
  return typeof value;
};

/**
 * A log-safe deep copy of [value].
 *  maxString: longest string kept (stack traces get more room).
 */
export const sanitize = (value, { maxString = 2000, depth = 0, seen = new WeakSet() } = {}) => {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string') {
    return value.length > maxString ? `${value.slice(0, maxString)}…[truncated ${value.length - maxString} chars]` : value;
  }
  if (t === 'number' || t === 'boolean') return value;
  if (t === 'bigint') return String(value);
  if (t === 'function' || t === 'symbol') return undefined;
  if (isBinary(value)) return { _binary: true, bytes: byteLengthOf(value) };
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (value instanceof Error) return serializeError(value);
  if (typeof value.toHexString === 'function') return value.toHexString();
  if (depth >= MAX_DEPTH) return '[MaxDepth]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    // Mongoose documents: plain data only, never the internals.
    if (typeof value.toObject === 'function' && value.$__ !== undefined) {
      return sanitize(value.toObject({ depopulate: true }), { maxString, depth, seen });
    }
    const next = { maxString, depth: depth + 1, seen };
    if (value instanceof Map) return sanitize(Object.fromEntries(value), next);
    if (value instanceof Set) return sanitize([...value], next);
    if (Array.isArray(value)) {
      const out = value.slice(0, MAX_ARRAY).map((v) => sanitize(v, next));
      if (value.length > MAX_ARRAY) out.push(`…[${value.length - MAX_ARRAY} more items]`);
      return out;
    }
    const out = {};
    const keys = Object.keys(value);
    for (const key of keys.slice(0, MAX_KEYS)) {
      if (isSecretKey(key)) {
        if (value[key] !== undefined && value[key] !== null && value[key] !== '') out[key] = REDACTED;
        else out[key] = value[key];
      } else if (isHealthKey(key) && value[key] && typeof value[key] === 'object') {
        out[key] = { _shapeOnly: true, shape: shapeOf(value[key]) };
      } else {
        const v = key === 'stack' ? sanitize(value[key], { ...next, maxString: 12000 }) : sanitize(value[key], next);
        if (v !== undefined) out[key] = v;
      }
    }
    if (keys.length > MAX_KEYS) out._moreKeys = keys.length - MAX_KEYS;
    return out;
  } finally {
    seen.delete(value);
  }
};

/** JSON.stringify that never throws (circular, BigInt, getters that throw). */
export const safeStringify = (value) => {
  try {
    return JSON.stringify(value);
  } catch {
    try {
      return JSON.stringify(sanitize(value));
    } catch (error) {
      return JSON.stringify({ _unserializable: true, reason: String(error?.message ?? error) });
    }
  }
};

/**
 * [value] sanitised and capped at [maxBytes] of JSON; over the cap it becomes
 * { _truncated: true, originalBytes, preview } so a reader knows it is partial.
 */
export const limitSize = (value, maxBytes, options = {}) => {
  const clean = sanitize(value, options);
  const json = safeStringify(clean);
  const bytes = json === undefined ? 0 : Buffer.byteLength(json);
  if (bytes <= maxBytes) return clean;
  return { _truncated: true, originalBytes: bytes, preview: json.slice(0, maxBytes) };
};
