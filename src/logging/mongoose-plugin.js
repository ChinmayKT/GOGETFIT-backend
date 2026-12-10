import mongoose from 'mongoose';

import { getContext } from './context.js';
import { log, loggingConfig } from './engine.js';
import { dbContextOf } from './http.js';
import { serializeError } from './sanitize.js';

/**
 * MongoDB operation logging through one global Mongoose plugin:
 *
 *  - every failed operation: DB_ERROR (model, collection, operation, record
 *    id, error code, stack) - then the error continues unchanged;
 *  - successful writes: DB_WRITE (operation, record id, counts, duration);
 *  - reads are only counted (and timed) per request, plus DB_SLOW_OPERATION
 *    when one takes longer than LOG_SLOW_DB_MS;
 *  - documents and filter values are never written - only ids and key names.
 *
 * Registered before any model is compiled (imported first by app.js).
 */

const WRITE_QUERY_OPS = ['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete'];
const READ_QUERY_OPS = ['find', 'findOne', 'countDocuments', 'estimatedDocumentCount', 'distinct'];
const QUERY_OPS = [...WRITE_QUERY_OPS, ...READ_QUERY_OPS];

const starts = new WeakMap();
const now = () => process.hrtime.bigint();
const msSince = (t) => (t === undefined ? undefined : Math.round(Number(now() - t) / 1e5) / 10);

const idOf = (value) => {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (typeof value.toHexString === 'function') return value.toHexString();
  if (Array.isArray(value.$in)) return `$in(${value.$in.length})`;
  return undefined;
};

const queryTarget = (query) => {
  let filter = {};
  try {
    filter = query.getFilter?.() ?? {};
  } catch {
    filter = {};
  }
  return {
    model: query.model?.modelName,
    collection: query.model?.collection?.collectionName ?? query.mongooseCollection?.collectionName,
    operation: query.op,
    recordId: idOf(filter._id),
    filterKeys: Object.keys(filter).slice(0, 15),
  };
};

const docTarget = (doc) => ({
  model: doc.constructor?.modelName,
  collection: doc.collection?.collectionName ?? doc.constructor?.collection?.collectionName,
  operation: 'save',
  recordId: idOf(doc._id),
});

const account = (durationMs, write) => {
  const ctx = getContext();
  if (!ctx?.db) return;
  ctx.db.ops += 1;
  if (write) ctx.db.writes += 1;
  if (durationMs !== undefined) ctx.db.ms += durationMs;
};

const resultCounts = (res) => {
  if (!res || typeof res !== 'object') return undefined;
  const out = {};
  for (const key of ['matchedCount', 'modifiedCount', 'upsertedCount', 'deletedCount']) {
    if (typeof res[key] === 'number') out[key] = res[key];
  }
  if (res.upsertedId) out.upsertedId = idOf(res.upsertedId);
  if (Object.keys(out).length === 0 && res._id) out.resultId = idOf(res._id);
  return Object.keys(out).length ? out : undefined;
};

const slowCheck = (target, durationMs) => {
  if (durationMs !== undefined && durationMs >= loggingConfig().slowDbMs) {
    log('warn', 'DB_SLOW_OPERATION', { db: target, durationMs, thresholdMs: loggingConfig().slowDbMs });
  }
};

const onSuccess = (target, durationMs, write, res) => {
  try {
    account(durationMs, write);
    slowCheck(target, durationMs);
    if (write && loggingConfig().logDbWrites) {
      log('info', 'DB_WRITE', { db: { ...target, result: resultCounts(res) }, durationMs });
    }
  } catch {
    // Never affects the operation.
  }
};

const onFailure = (target, durationMs, error) => {
  try {
    account(durationMs, WRITE_QUERY_OPS.includes(target.operation) || target.operation === 'save' || target.operation === 'insertMany');
    log('error', 'DB_ERROR', { db: { ...target, ...(dbContextOf(error) ?? {}) }, durationMs, error: serializeError(error) });
  } catch {
    // Never affects the operation.
  }
};

// Embedded documents run their own save hooks inside the parent's save: skipped.
const isSubdocument = (doc) => Boolean(doc?.$isSubdocument || doc?.$isSingleNested || doc?.$isArraySubdocument);

export const loggingPlugin = (schema) => {
  // Query operations.
  schema.pre(QUERY_OPS, function markStart() {
    starts.set(this, now());
  });
  schema.post(QUERY_OPS, function afterQuery(res) {
    onSuccess(queryTarget(this), msSince(starts.get(this)), WRITE_QUERY_OPS.includes(this.op), res);
  });
  schema.post(QUERY_OPS, function queryFailed(error, res, next) {
    onFailure(queryTarget(this), msSince(starts.get(this)), error);
    next(error);
  });

  // Document save (insert or update of one document).
  schema.pre('save', function markSaveStart() {
    if (isSubdocument(this)) return;
    starts.set(this, { t: now(), isNew: this.isNew });
  });
  schema.post('save', function afterSave(doc) {
    if (isSubdocument(this)) return;
    const s = starts.get(this);
    onSuccess({ ...docTarget(this), operation: s?.isNew ? 'insert' : 'save' }, msSince(s?.t), true, { _id: doc?._id });
  });
  schema.post('save', function saveFailed(error, doc, next) {
    if (!isSubdocument(this)) {
      const s = starts.get(this);
      onFailure({ ...docTarget(this), operation: s?.isNew ? 'insert' : 'save' }, msSince(s?.t), error);
    }
    next(error);
  });

  // insertMany (Model.create with many documents uses save per document).
  schema.post('insertMany', function afterInsertMany(docs) {
    onSuccess({ model: this.modelName, collection: this.collection?.collectionName, operation: 'insertMany', count: Array.isArray(docs) ? docs.length : undefined }, undefined, true, undefined);
  });
  schema.post('insertMany', function insertManyFailed(error, docs, next) {
    onFailure({ model: this.modelName, collection: this.collection?.collectionName, operation: 'insertMany' }, undefined, error);
    next(error);
  });

  // Aggregations (reads): counted, timed, failures logged.
  schema.pre('aggregate', function markAggregateStart() {
    starts.set(this, now());
  });
  schema.post('aggregate', function afterAggregate() {
    const target = { model: this._model?.modelName, collection: this._model?.collection?.collectionName, operation: 'aggregate', stages: this.pipeline?.().length };
    onSuccess(target, msSince(starts.get(this)), false);
  });
  schema.post('aggregate', function aggregateFailed(error, res, next) {
    onFailure({ model: this._model?.modelName, collection: this._model?.collection?.collectionName, operation: 'aggregate' }, msSince(starts.get(this)), error);
    next(error);
  });
};

let registered = false;
/** Registers the plugin globally (once). Must run before models are compiled. */
export const registerMongooseLogging = () => {
  if (registered) return;
  registered = true;
  mongoose.plugin(loggingPlugin);
};

/**
 * Connection-level events: connected, disconnected, reconnected, errors and
 * driver pool problems (checkout failures = pool exhaustion / timeouts).
 */
export const watchMongoConnection = (connection = mongoose.connection) => {
  if (!connection.__logWatched) {
    connection.__logWatched = true;
    watchConnectionEvents(connection);
  }
  watchClientEvents(connection);
};

const watchConnectionEvents = (connection) => {
  connection.on('connected', () => log('info', 'DB_CONNECTED', { db: { name: connection.name, host: connection.host } }));
  connection.on('disconnected', () => log('warn', 'DB_DISCONNECTED', { db: { name: connection.name } }));
  connection.on('reconnected', () => log('info', 'DB_RECONNECTED', { db: { name: connection.name } }));
  connection.on('error', (error) => log('error', 'DB_CONNECTION_ERROR', { db: { name: connection.name, ...(dbContextOf(error) ?? {}) }, error: serializeError(error) }));
};

const watchClientEvents = (connection) => {
  let client = null;
  try {
    client = connection.getClient?.();
  } catch {
    client = null;
  }
  if (client && !client.__logWatched) {
    client.__logWatched = true;
    client.on('connectionCheckOutFailed', (event) => log('warn', 'DB_POOL_CHECKOUT_FAILED', { db: { address: event.address, reason: String(event.reason?.message ?? event.reason) } }));
    client.on('connectionPoolCleared', (event) => log('warn', 'DB_POOL_CLEARED', { db: { address: event.address } }));
    client.on('serverHeartbeatFailed', (event) => log('warn', 'DB_HEARTBEAT_FAILED', { db: { address: event.connectionId, reason: String(event.failure?.message ?? event.failure) } }));
  }
};
