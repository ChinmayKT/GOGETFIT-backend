import mongoose from 'mongoose';

/**
 * Callback Requests: a member asks the sales team to call them back about the
 * plans in their cart. No order, no payment, no change to the cart.
 *
 * Unlike the cart, the products ARE copied here: the request records what the
 * member was looking at when they asked, so it must survive the item being
 * removed, bought or repriced afterwards.
 *
 * callStatus changes only through the admin complete / reopen endpoints.
 */

export const PREFERRED_TIMES = ['FIRST_HALF', 'SECOND_HALF', 'EVENING'];
export const CALL_STATUSES = ['NOT_DONE', 'DONE'];
export const COMMENTS_MAX_LENGTH = 500;

const productSchema = new mongoose.Schema(
  {
    /** The GoGetFit plan. */
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'GogetfitPlan', required: true },
    cartItemId: { type: mongoose.Schema.Types.ObjectId, ref: 'CartItem', default: null },
    productName: { type: String, default: null },
    coachName: { type: String, default: null },
    image: { type: String, default: null },
    duration: { type: String, default: null },
    price: { type: Number, default: null },
    quantity: { type: Number, default: 1 },
  },
  { _id: false },
);

/** One completed call that was later reopened. */
const historySchema = new mongoose.Schema(
  {
    comments: { type: String, default: null },
    completedAt: { type: Date, default: null },
    completedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reopenedAt: { type: Date, required: true },
    reopenedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { _id: false },
);

const callRequestSchema = new mongoose.Schema(
  {
    /** The member, always from the verified token. */
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    /** From the member's profile at request time, never from the client. */
    customerName: { type: String, default: null },
    /** The registered number with country code ("+919876543210"). */
    phoneNumber: { type: String, default: null },
    products: { type: [productSchema], default: [] },
    preferredTime: { type: String, enum: PREFERRED_TIMES, required: true },
    callStatus: { type: String, enum: CALL_STATUSES, default: 'NOT_DONE' },
    comments: { type: String, default: null, maxlength: COMMENTS_MAX_LENGTH },
    requestedAt: { type: Date, default: () => new Date() },
    completedAt: { type: Date, default: null },
    completedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    history: { type: [historySchema], default: [] },
    /** Client-generated per attempt; a retry with the same key returns the original. */
    idempotencyKey: { type: String },
  },
  { timestamps: true, versionKey: false, collection: 'call_requests' },
);

callRequestSchema.index({ requestedAt: -1 }, { name: 'call_requested' });
callRequestSchema.index({ callStatus: 1, requestedAt: -1 }, { name: 'call_status_requested' });
callRequestSchema.index({ userId: 1, requestedAt: -1 }, { name: 'call_user_requested' });
callRequestSchema.index({ 'products.productId': 1 }, { name: 'call_product' });
/** Enforced by the database, so two concurrent retries cannot both insert. */
callRequestSchema.index(
  { userId: 1, idempotencyKey: 1 },
  { unique: true, name: 'uniq_call_idempotency', partialFilterExpression: { idempotencyKey: { $exists: true } } },
);

/**
 * The callback lock: at most ONE pending (NOT_DONE) request per member. The
 * lock IS that request - DONE releases it, reopen re-takes it - and concurrent
 * inserts from two devices are decided here, not by a read check.
 * Before deploying: existing data must not hold two NOT_DONE rows for one user.
 */
callRequestSchema.index(
  { userId: 1 },
  { unique: true, name: 'uniq_call_pending_per_user', partialFilterExpression: { callStatus: 'NOT_DONE' } },
);

export const CallRequest = mongoose.model('CallRequest', callRequestSchema);
export default CallRequest;
