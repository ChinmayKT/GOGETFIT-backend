import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-request (or per-job) logging context, carried across awaits with
 * AsyncLocalStorage - Node's own mechanism for this.
 *
 * A request's context holds a reference to `req`, so the identity logged is
 * always `req.user`: the document requireAuth loaded from the database for a
 * verified token. Nothing a client sends in a body, query or header can set
 * it. `user` on the context is only for flows where the server itself has just
 * established who the caller is (a completed OTP login).
 */
const storage = new AsyncLocalStorage();

export const runWithContext = (ctx, fn) => storage.run(ctx, fn);
export const getContext = () => storage.getStore();

/** The safe identity summary of a user document or public user object. */
export const userSummary = (user) => {
  if (!user) return null;
  const id = user._id ?? user.id;
  const phone = typeof user.phone === 'string' ? user.phone : (user.phone?.normalized ?? null);
  return {
    id: id === undefined || id === null ? null : String(id),
    name: user.profile?.name ?? (typeof user.name === 'string' ? user.name : null),
    phone,
    roles: Array.isArray(user.roles) ? [...user.roles] : undefined,
  };
};

/** Records that the server has verified who this request is (e.g. after OTP login). */
export const setContextUser = (user) => {
  const ctx = storage.getStore();
  if (ctx) ctx.user = user;
};

/** The correlation fields every entry of this context carries. */
export const contextFields = (ctx = storage.getStore()) => {
  if (!ctx) return {};
  const out = {};
  if (ctx.requestId) out.requestId = ctx.requestId;
  if (ctx.jobId) {
    out.jobId = ctx.jobId;
    out.jobName = ctx.jobName;
  }
  if (ctx.originRequestId) out.originRequestId = ctx.originRequestId;
  const user = ctx.req?.user ?? ctx.user;
  if (user) out.user = userSummary(user);
  return out;
};
