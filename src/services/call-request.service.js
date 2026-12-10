import mongoose from 'mongoose';

import CallRequest from '../models/call-request.model.js';
import CartItem from '../models/cart-item.model.js';
import User from '../models/user.model.js';
import { ERROR_CODES, badRequest, conflict, notFound } from '../utils/errors.js';
import { traced } from '../logging/index.js';

/**
 * Callback Requests. Identity, phone and products all come from the database
 * (the token's user and their active cart) - never from the request body.
 */

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
export const PENDING_MESSAGE = 'Your callback request has been received. Our team will contact you in 2-3 working days.';
export const ELIGIBLE_MESSAGE = 'You can request a callback.';
const ADMIN_PENDING_MESSAGE = 'This customer already has a pending callback request.';

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const iso = (date) => (date ? new Date(date).toISOString() : null);
const idOrNull = (id) => (id ? String(id) : null);

// ─── serialization ────────────────────────────────────────────────────────────

/** Admin names for every completedBy / reopenedBy on these docs, in one query. */
const loadActorNames = async (docs) => {
  const ids = new Set();
  for (const doc of docs) {
    if (doc.completedBy) ids.add(String(doc.completedBy));
    for (const h of doc.history ?? []) {
      if (h.completedBy) ids.add(String(h.completedBy));
      if (h.reopenedBy) ids.add(String(h.reopenedBy));
    }
  }
  if (ids.size === 0) return new Map();
  const users = await User.find({ _id: { $in: [...ids] } }, { 'profile.name': 1 }).lean();
  return new Map(users.map((u) => [String(u._id), u.profile?.name ?? null]));
};

/** Keeps the id even when the admin's account no longer exists. */
const actor = (id, names) => (id ? { id: String(id), name: names.get(String(id)) ?? null } : null);

export const toCallRequest = (doc, names = new Map()) => ({
  id: String(doc._id),
  userId: idOrNull(doc.userId),
  customerName: doc.customerName ?? null,
  phoneNumber: doc.phoneNumber ?? null,
  products: (doc.products ?? []).map((p) => ({
    productId: idOrNull(p.productId),
    cartItemId: idOrNull(p.cartItemId),
    productName: p.productName ?? null,
    coachName: p.coachName ?? null,
    image: p.image ?? null,
    duration: p.duration ?? null,
    price: p.price ?? null,
    quantity: p.quantity ?? 1,
  })),
  preferredTime: doc.preferredTime,
  callStatus: doc.callStatus,
  comments: doc.comments ?? null,
  requestedAt: iso(doc.requestedAt),
  completedAt: iso(doc.completedAt),
  completedBy: actor(doc.completedBy, names),
  history: (doc.history ?? []).map((h) => ({
    comments: h.comments ?? null,
    completedAt: iso(h.completedAt),
    completedBy: actor(h.completedBy, names),
    reopenedAt: iso(h.reopenedAt),
    reopenedBy: actor(h.reopenedBy, names),
  })),
  updatedAt: iso(doc.updatedAt),
});

const serializeOne = async (doc) => toCallRequest(doc, await loadActorNames([doc]));

// ─── member ───────────────────────────────────────────────────────────────────

/** The registered number with its country code, e.g. "+919876543210". */
const registeredPhone = (phone) => {
  if (phone?.e164) return phone.e164;
  if (phone?.normalized) return `+${phone.normalized}`;
  return null;
};

/** The member's ACTIVE cart, frozen into request products. */
const snapshotCart = async (userId) => {
  const items = await CartItem.find({ userId, status: 'active' })
    .sort({ addedAt: -1, _id: -1 })
    .populate([
      { path: 'coachId', select: 'userId', populate: { path: 'userId', select: 'profile.name' } },
      { path: 'planId', select: 'name durationWeeks pricing image' },
    ])
    .lean();

  return items
    .filter((item) => item.planId)
    .map((item) => ({
      productId: item.planId._id,
      cartItemId: item._id,
      productName: item.planId.name ?? null,
      coachName: item.coachId?.userId?.profile?.name ?? null,
      // The stored media URL, as every other endpoint serves plan images.
      image: item.planId.image?.url ?? null,
      duration: item.planId.durationWeeks ? `${item.planId.durationWeeks} Weeks` : null,
      price: item.planId.pricing?.basePrice ?? null,
      quantity: 1,
    }));
};

/**
 * The lock: a member may have at most ONE NOT_DONE request, enforced by the
 * unique partial index on { userId } (see the model). Completing the request
 * releases it; reopening re-locks it.
 */
const findPending = (userId) => CallRequest.findOne({ userId, callStatus: 'NOT_DONE' }).lean();

const toActiveRequest = (doc) =>
  doc
    ? { id: String(doc._id), callStatus: doc.callStatus, preferredTime: doc.preferredTime, requestedAt: iso(doc.requestedAt) }
    : null;

const pendingError = (doc) =>
  conflict(ERROR_CODES.CALL_REQUEST_PENDING, PENDING_MESSAGE, { activeRequest: toActiveRequest(doc) });

/** GET /api/call-requests/eligibility - always live, independent of the cart. */
export const getEligibility = async (userId) => {
  const pending = await findPending(userId);
  return {
    canRequestCallback: !pending,
    activeRequest: toActiveRequest(pending),
    message: pending ? PENDING_MESSAGE : ELIGIBLE_MESSAGE,
  };
};

/**
 * Creates a callback request from the member's own profile and cart.
 * Returns { callRequest, created } - created=false means the original request
 * for the same idempotencyKey was returned (a retry). A member who already has
 * a pending request gets 409 CALL_REQUEST_PENDING.
 */
const createCallRequestImpl = async (userId, { preferredTime, idempotencyKey = null }, now = new Date()) => {
  const byKey = () => (idempotencyKey ? CallRequest.findOne({ userId, idempotencyKey }).lean() : null);

  const retry = await byKey();
  if (retry) return { callRequest: await serializeOne(retry), created: false };

  const pending = await findPending(userId);
  if (pending) throw pendingError(pending);

  const user = await User.findById(userId, { 'profile.name': 1, phone: 1 }).lean();
  if (!user) throw notFound(ERROR_CODES.USER_NOT_FOUND, 'User not found');

  const products = await snapshotCart(userId);
  if (products.length === 0) throw badRequest(ERROR_CODES.CART_EMPTY, 'Your cart is empty');

  try {
    const doc = await CallRequest.create({
      userId,
      customerName: user.profile?.name ?? null,
      phoneNumber: registeredPhone(user.phone),
      products,
      preferredTime,
      requestedAt: now,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    return { callRequest: await serializeOne(doc.toObject()), created: true };
  } catch (error) {
    // Lost an insert race (no read-then-write gap: the unique indexes decide).
    if (error?.code === 11000) {
      const winner = await byKey();
      if (winner) return { callRequest: await serializeOne(winner), created: false };
      const active = await findPending(userId);
      if (active) throw pendingError(active);
    }
    throw error;
  }
};

// ─── admin ────────────────────────────────────────────────────────────────────

export const buildCallRequestFilter = ({ search, productId, preferredTime, status, from, to } = {}) => {
  const filter = {};
  if (productId) filter['products.productId'] = new mongoose.Types.ObjectId(productId);
  if (preferredTime) filter.preferredTime = preferredTime;
  if (status) filter.callStatus = status;
  if (from || to) {
    filter.requestedAt = {};
    if (from) filter.requestedAt.$gte = from;
    if (to) filter.requestedAt.$lte = to;
  }
  const term = String(search ?? '').trim();
  if (term !== '') {
    const pattern = new RegExp(escapeRegex(term), 'i');
    filter.$or = [{ customerName: pattern }, { phoneNumber: pattern }];
  }
  return filter;
};

export const listCallRequests = async (params = {}) => {
  const page = params.page ?? 1;
  const pageSize = Math.min(params.pageSize ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
  const filter = buildCallRequestFilter(params);

  const [docs, total, counts] = await Promise.all([
    CallRequest.find(filter)
      .sort({ requestedAt: -1, _id: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    CallRequest.countDocuments(filter),
    // Summary is over ALL requests, not the filtered set.
    CallRequest.aggregate([{ $group: { _id: '$callStatus', count: { $sum: 1 } } }]),
  ]);

  const byStatus = Object.fromEntries(counts.map((c) => [c._id, c.count]));
  const names = await loadActorNames(docs);
  return {
    items: docs.map((doc) => toCallRequest(doc, names)),
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    summary: {
      total: (byStatus.NOT_DONE ?? 0) + (byStatus.DONE ?? 0),
      notDone: byStatus.NOT_DONE ?? 0,
      done: byStatus.DONE ?? 0,
    },
  };
};

const notFoundError = () => notFound(ERROR_CODES.CALL_REQUEST_NOT_FOUND, 'Callback request not found');

export const getCallRequestById = async (id) => {
  const doc = await CallRequest.findById(id).lean();
  if (!doc) throw notFoundError();
  return serializeOne(doc);
};

/** NOT_DONE -> DONE, atomically. A DONE call is never silently overwritten. */
const completeCallRequestImpl = async (id, adminId, comments, now = new Date()) => {
  const doc = await CallRequest.findOneAndUpdate(
    { _id: id, callStatus: 'NOT_DONE' },
    { $set: { callStatus: 'DONE', comments, completedAt: now, completedBy: adminId } },
    { returnDocument: 'after' },
  ).lean();
  if (doc) return serializeOne(doc);
  if (await CallRequest.exists({ _id: id })) {
    throw conflict(ERROR_CODES.CALL_ALREADY_DONE, 'This call is already marked as done');
  }
  throw notFoundError();
};

/**
 * DONE -> NOT_DONE, atomically: the completed call moves into history and the
 * comment stays visible (and the member is locked again). One pipeline update, so no second writer can slip
 * between the read of the old values and the write.
 */
const reopenCallRequestImpl = async (id, adminId, now = new Date()) => {
  const doc = await CallRequest.findOneAndUpdate(
    { _id: id, callStatus: 'DONE' },
    [
      {
        $set: {
          history: {
            $concatArrays: [
              { $ifNull: ['$history', []] },
              [
                {
                  comments: '$comments',
                  completedAt: '$completedAt',
                  completedBy: '$completedBy',
                  reopenedAt: now,
                  reopenedBy: new mongoose.Types.ObjectId(String(adminId)),
                },
              ],
            ],
          },
          callStatus: 'NOT_DONE',
          completedAt: null,
          completedBy: null,
          updatedAt: now,
        },
      },
    ],
    { returnDocument: 'after', updatePipeline: true, timestamps: false },
  )
    .lean()
    .catch((error) => {
      // The customer has a newer pending request: the unique partial index
      // refuses a second NOT_DONE, so the update is not applied at all.
      if (error?.code === 11000) throw conflict(ERROR_CODES.CALL_REQUEST_PENDING, ADMIN_PENDING_MESSAGE);
      throw error;
    });
  if (doc) return serializeOne(doc);
  if (await CallRequest.exists({ _id: id })) {
    throw conflict(ERROR_CODES.CALL_NOT_DONE, 'This call is not marked as done');
  }
  throw notFoundError();
};

// Execution logging: start / completion / failure of these operations, tied to the request.
export const createCallRequest = traced('callRequest.createCallRequest', createCallRequestImpl, { event: 'CALLBACK_REQUEST_CREATE', describe: (userId, input) => ({ userId: String(userId), preferredTime: input?.preferredTime ?? null }) });
export const completeCallRequest = traced('callRequest.completeCallRequest', completeCallRequestImpl, { event: 'CALLBACK_REQUEST_COMPLETE', describe: (id, adminId) => ({ callRequestId: String(id), adminId: String(adminId ?? '') }) });
export const reopenCallRequest = traced('callRequest.reopenCallRequest', reopenCallRequestImpl, { event: 'CALLBACK_REQUEST_REOPEN', describe: (id, adminId) => ({ callRequestId: String(id), adminId: String(adminId ?? '') }) });
