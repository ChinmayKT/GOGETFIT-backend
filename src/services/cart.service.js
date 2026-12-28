import mongoose from 'mongoose';

import CartItem from '../models/cart-item.model.js';
import Coach from '../models/coach.model.js';
import Coupon from '../models/coupon.model.js';
import EnrolledClient from '../models/enrolled-client.model.js';
import GogetfitPlan, { PLAN_CURRENCY } from '../models/gogetfit-plan.model.js';
import GoGetFitCoins from '../models/gogetfit-coins.model.js';
import { ROLE_CLIENT, mergeRoles } from '../constants/roles.js';
import User from '../models/user.model.js';
import { couponStatusFilter, getCouponStatus } from '../utils/coupon-status.js';
import { pageMeta, pageParams } from '../utils/pagination.js';
import { ERROR_CODES, badRequest, conflict, notFound } from '../utils/errors.js';
import { assertCoachHasSlots, consumeSlots, prepareBooking, seatsForPlan } from './coach-capacity.service.js';
import { recordReferralForEnrollment, resolveAmbassadorCoupon } from './brand-ambassador.service.js';
import { priceAfterCoupon } from './enrolled-client.service.js';
import { countClientsCoached, toMemberCoach } from './coach.service.js';
import { toMemberPlan } from './gogetfit-plan.service.js';
import { traced } from '../logging/index.js';

/**
 * The member's cart, and the purchase that turns a cart item into an enrollment.
 *
 * Everything that decides money is decided here, on the server: the plan price
 * comes from the plan, the discount from the coupon, the total from
 * `priceAfterCoupon` - the same integer-truncating rule the admin enrollment and
 * the legacy checkout use. Nothing the app sends about price or discount is read.
 */

const iso = (date) => (date ? new Date(date).toISOString() : null);

const toImageRef = (image) => (image?.url ? { url: image.url, storageKey: image.storageKey ?? null } : null);

/**
 * What the cart and checkout screens show for one item. [clientsCoachedCount]
 * is the coach's real lifetime client count (countClientsCoached - the same
 * rule as GET /coaches); 0 when not worked out.
 */
export const toCartItem = (doc, pricing = null, clientsCoachedCount = 0) => ({
  id: String(doc._id),
  status: doc.status,
  addedAt: iso(doc.addedAt),
  updatedAt: iso(doc.updatedAt),
  /**
   * The coach and the plan in exactly the shapes the member API already serves
   * them in (`GET /coaches` and `GET /coaches/:id/plans`), produced by those
   * same mappers. The app parses a cart line with the models it already has,
   * and the two surfaces cannot drift apart.
   */
  coach: doc.coachId ? toMemberCoach(doc.coachId, doc.coachId.userId, null, clientsCoachedCount) : null,
  plan: doc.planId ? toMemberPlan(doc.planId) : null,
  /** The live price, flattened for convenience; the same figure as plan.pricing.basePrice. */
  price: doc.planId?.pricing?.basePrice ?? null,
  currency: PLAN_CURRENCY,
  pricing,
});

/** Each cart line's coach's real client count, keyed by coach id, in one query. */
const coachCountsFor = async (docs) => {
  const ids = [...new Map(docs.filter((d) => d.coachId?._id).map((d) => [String(d.coachId._id), d.coachId._id])).values()];
  return ids.length ? countClientsCoached(ids) : new Map();
};
const countFor = (counts, doc) => (doc.coachId?._id ? counts.get(String(doc.coachId._id)) ?? 0 : 0);

const POPULATE = [
  {
    path: 'coachId',
    populate: { path: 'userId', select: 'profile.name profile.gender profile.city profile.email phone' },
  },
  { path: 'planId' },
];

/**
 * The rules a coach + plan pair must satisfy to be bought. Identical to the
 * admin enrollment's checks, because a member buying a plan and an admin
 * recording the same purchase must not be able to disagree.
 *
 * @param session optional - passed when running inside the purchase transaction
 */
export const assertPurchasable = async ({ coachId, planId }, session = null) => {
  const q = (query) => (session ? query.session(session) : query);

  const plan = await q(GogetfitPlan.findById(planId)).lean();
  if (!plan) throw notFound(ERROR_CODES.GOGETFIT_PLAN_NOT_FOUND, 'Plan not found');
  if (plan.status !== 'active' || plan.deletedAt) {
    throw badRequest(ERROR_CODES.GOGETFIT_PLAN_INACTIVE, 'This plan is no longer available');
  }

  const coach = await q(Coach.findById(coachId)).lean();
  if (!coach) throw notFound(ERROR_CODES.COACH_NOT_FOUND, 'Coach not found');
  if (coach.status !== 'active') throw badRequest(ERROR_CODES.COACH_INACTIVE, 'This coach is not available');

  const coachUser = await q(User.findById(coach.userId, { status: 1 })).lean();
  if (!coachUser || coachUser.status !== 'active') {
    throw badRequest(ERROR_CODES.COACH_INACTIVE, "This coach's account is not active");
  }

  // A coach offers exactly the active plans of their own level.
  if (plan.coachLevel && plan.coachLevel !== coach.profile?.level) {
    throw badRequest(
      ERROR_CODES.PLAN_NOT_OFFERED_BY_COACH,
      `This coach (${coach.profile?.level ?? 'no level'}) does not offer ${plan.coachLevel} plans`,
    );
  }

  // The purchase transaction claims the slots itself, which is the real check.
  if (!session) await assertCoachHasSlots(coach, new Date(), seatsForPlan(plan));

  return { plan, coach };
};

/**
 * A coupon the member may actually use: not deleted and active by today's
 * calendar date. A private ("Visible to All: No") coupon is never listed, but
 * works when its exact code is typed; picked by id, only a public one does.
 */
export const resolveMemberCoupon = async (couponId, { code = null, session = null, at = new Date(), userId = null } = {}) => {
  if (!couponId && !code) return null;

  const filter = couponId
    ? { _id: couponId }
    : { code: String(code).trim().toUpperCase() };

  const query = Coupon.findOne(filter);
  const coupon = await (session ? query.session(session) : query).lean();

  // Not an admin coupon: it may be a Brand Ambassador code, typed by the member.
  if (!coupon && !couponId) {
    const ambassador = await resolveAmbassadorCoupon(code, { userId, session });
    if (ambassador) return ambassador;
  }
  if (!coupon) throw notFound(ERROR_CODES.COUPON_NOT_FOUND, 'Coupon not found');
  if (couponId && coupon.visibility !== 'public') {
    // Not "forbidden": a member must not learn that a private coupon exists.
    throw notFound(ERROR_CODES.COUPON_NOT_FOUND, 'Coupon not found');
  }
  if (getCouponStatus(coupon.validFrom, coupon.validTo, at) !== 'active') {
    throw badRequest(ERROR_CODES.COUPON_INACTIVE, `Coupon ${coupon.code} is not valid today`);
  }
  return coupon;
};

/**
 * The price with the member's GoGetFit Coins spent on it: 1 coin = ₹1, never
 * more than the balance or the price. The same shape as `priceAfterCoupon`,
 * so everything downstream reads one pricing object. Nothing is deducted here.
 */
const priceWithCoins = async (basePrice, userId, session = null) => {
  const query = GoGetFitCoins.findOne({ clientId: userId }, { balance: 1 });
  const balance = Math.trunc((await (session ? query.session(session) : query).lean())?.balance ?? 0);
  if (balance <= 0) throw badRequest(ERROR_CODES.NO_COINS, "You don't have any GoGetFit Coins to use yet");
  const redeemed = Math.min(balance, basePrice);
  return {
    originalAmount: basePrice,
    discountPercent: 0,
    discountAmount: redeemed,
    finalAmount: basePrice - redeemed,
    coins: { redeemed, balance },
  };
};

/** The member's cart: active items only, newest first. */
export const listCart = async (userId) => {
  const docs = await CartItem.find({ userId, status: 'active' })
    .sort({ addedAt: -1, _id: -1 })
    .populate(POPULATE)
    .lean();

  const counts = await coachCountsFor(docs);
  const items = docs.map((doc) => toCartItem(doc, null, countFor(counts, doc)));
  const subtotal = items.reduce((sum, item) => sum + (item.price ?? 0), 0);

  return { items, count: items.length, subtotal, currency: PLAN_CURRENCY };
};

/**
 * Adds a coach + plan to the cart. The unique partial index is what actually
 * prevents a duplicate - two taps in the same moment both pass a read check, so
 * the duplicate key error is caught and reported rather than prevented by reading.
 */
const addToCartImpl = async (userId, { coachId, planId }) => {
  await assertPurchasable({ coachId, planId });

  try {
    const created = await CartItem.create({ userId, coachId, planId, status: 'active', addedAt: new Date() });
    const doc = await CartItem.findById(created._id).populate(POPULATE).lean();
    return toCartItem(doc, null, countFor(await coachCountsFor([doc]), doc));
  } catch (error) {
    if (error?.code === 11000) {
      throw conflict(ERROR_CODES.CART_ITEM_EXISTS, 'This plan is already in your cart');
    }
    throw error;
  }
};

/**
 * Removes one item. Scoped by userId in the query itself, so one member can
 * never remove another's item - a wrong id is simply "not found".
 */
const removeFromCartImpl = async (userId, cartItemId) => {
  if (!mongoose.isValidObjectId(cartItemId)) return null;

  const doc = await CartItem.findOneAndUpdate(
    { _id: cartItemId, userId, status: 'active' },
    { $set: { status: 'removed', removedAt: new Date() } },
    { new: true },
  )
    .populate(POPULATE)
    .lean();

  return doc ? toCartItem(doc) : null;
};

/**
 * Coupons a member may choose at checkout: public and active today, one page
 * of 25 ([params.page]). Validity is part of the query (the same rule as
 * getCouponStatus), so expired coupons are never read; biggest discount first,
 * code then _id as tie-breakers so pages never overlap.
 */
export const listMemberCoupons = async (params = {}, at = new Date()) => {
  const { page, pageSize, skip } = pageParams(params);
  const filter = { visibility: 'public', ...couponStatusFilter('active', at) };
  const [docs, total] = await Promise.all([
    Coupon.find(filter, { code: 1, description: 1, discount: 1, validTo: 1 })
      .sort({ 'discount.value': -1, code: 1, _id: 1 })
      .skip(skip)
      .limit(pageSize)
      .lean(),
    Coupon.countDocuments(filter),
  ]);

  return {
    coupons: docs.map((c) => ({
      id: String(c._id),
      code: c.code,
      description: c.description ?? null,
      discountPercent: c.discount?.value ?? 0,
      validTo: iso(c.validTo),
    })),
    pagination: pageMeta(page, pageSize, total),
  };
};

/**
 * The authoritative total for one cart item, with an optional coupon. The app
 * displays what this returns and never computes a discount of its own.
 */
const quoteCartItemImpl = async (userId, cartItemId, { couponId = null, couponCode = null, useCoins = false, at = new Date() } = {}) => {
  if (!mongoose.isValidObjectId(cartItemId)) return null;

  const item = await CartItem.findOne({ _id: cartItemId, userId, status: 'active' }).lean();
  if (!item) return null;

  const { plan } = await assertPurchasable({ coachId: item.coachId, planId: item.planId });
  if (useCoins) {
    const doc = await CartItem.findById(item._id).populate(POPULATE).lean();
    return toCartItem(doc, { ...(await priceWithCoins(plan.pricing.basePrice, userId)), currency: PLAN_CURRENCY, coupon: null }, countFor(await coachCountsFor([doc]), doc));
  }
  const coupon = await resolveMemberCoupon(couponId, { code: couponCode, at, userId });
  const pricing = priceAfterCoupon(plan.pricing.basePrice, coupon?.discount?.value ?? 0);

  const doc = await CartItem.findById(item._id).populate(POPULATE).lean();
  return toCartItem(doc, {
    ...pricing,
    currency: PLAN_CURRENCY,
    coupon: coupon
      ? {
          // An ambassador code has no admin-coupon id, and a hidden coupon's id is
          // not given out: the app sends either back by code.
          id: coupon._id && coupon.visibility === 'public' ? String(coupon._id) : null,
          code: coupon.code,
          discountPercent: coupon.discount?.value ?? 0,
          kind: coupon.ambassador ? 'ambassador' : 'coupon',
        }
      : null,
  }, countFor(await coachCountsFor([doc]), doc));
};

/**
 * Turns one cart item into an enrollment.
 *
 * Everything runs in a single transaction: the coach, plan and coupon are
 * re-validated at this moment (not when the item was added), the price is
 * recomputed from the plan, the enrollment is created and the cart item is
 * marked purchased. A failure anywhere leaves the cart exactly as it was and
 * creates no enrollment.
 *
 * Idempotent on `paymentReference`: a retried request returns the enrollment the
 * first one created instead of making a second, so a double-tap or a lost
 * response resolve to one enrollment.
 *
 * NOT PROOF OF PAYMENT: today the app generates this reference itself and nothing
 * here verifies it. See docs/coach-monthly-slots.md before accepting real payments.
 */
const purchaseCartItemImpl = async (
  userId,
  cartItemId,
  { couponId = null, couponCode = null, useCoins = false, paymentReference, paymentMethod = null, at = new Date() },
) => {
  if (!mongoose.isValidObjectId(cartItemId)) return null;
  if (!paymentReference) throw badRequest(ERROR_CODES.VALIDATION_ERROR, 'paymentReference is required');

  // Outside the transaction: a retry must answer from the committed state.
  const alreadyPaid = await EnrolledClient.findOne({ userId, 'payment.transactionId': paymentReference }).lean();
  if (alreadyPaid) {
    return { enrolledClientId: String(alreadyPaid._id), idempotent: true };
  }

  const pending = await CartItem.findOne({ _id: cartItemId, userId }, { coachId: 1 }).lean();
  if (pending) await prepareBooking(pending.coachId, at);

  const session = await mongoose.startSession();
  let createdId = null;
  let pricing = null;

  try {
    await session.withTransaction(async () => {
      const item = await CartItem.findOne({ _id: cartItemId, userId }).session(session).lean();
      if (!item) throw notFound(ERROR_CODES.CART_ITEM_NOT_FOUND, 'Cart item not found');

      if (item.status === 'purchased') {
        // A row left by the earlier "mark as purchased" behaviour.
        createdId = item.enrolledClientId;
        return;
      }
      if (item.status !== 'active') throw badRequest(ERROR_CODES.CART_ITEM_NOT_ACTIVE, 'This cart item is no longer active');

      const user = await User.findById(userId, { status: 1, profile: 1, phone: 1, roles: 1 }).session(session).lean();
      if (!user) throw notFound(ERROR_CODES.USER_NOT_FOUND, 'User not found');
      if (user.status !== 'active') throw badRequest(ERROR_CODES.USER_INACTIVE, `User is ${user.status ?? 'not active'}`);

      // Re-validated now, not when the item went into the cart.
      const { plan, coach } = await assertPurchasable({ coachId: item.coachId, planId: item.planId }, session);
      const coupon = useCoins ? null : await resolveMemberCoupon(couponId, { code: couponCode, session, at, userId: user._id });

      pricing = useCoins
        ? await priceWithCoins(plan.pricing.basePrice, user._id, session)
        : priceAfterCoupon(plan.pricing.basePrice, coupon?.discount?.value ?? 0);

      // Coins are spent here and only here, in the purchase's transaction: the
      // guard on the balance makes a concurrent spend fail instead of going
      // below zero, and an abort anywhere below gives them back.
      if (pricing.coins) {
        const spent = await GoGetFitCoins.updateOne(
          { clientId: user._id, balance: { $gte: pricing.coins.redeemed } },
          { $inc: { balance: -pricing.coins.redeemed } },
          { session },
        );
        if (spent.modifiedCount !== 1) throw badRequest(ERROR_CODES.NO_COINS, 'Your coin balance changed. Please apply your coins again.');
      }

      // The plan's whole group is held now (a 4-person plan holds 4), from the
      // plan as re-read in this transaction, never from the app.
      const capacitySeats = seatsForPlan(plan);
      const capacityAccountingMonth = await consumeSlots(coach._id, at, session, { seats: capacitySeats });

      const [enrollment] = await EnrolledClient.create(
        [
          {
            userId: user._id,
            planId: plan._id,
            coachId: coach._id,
            couponId: coupon?._id ?? null,
            ambassadorCouponId: coupon?.ambassador?._id ?? null,
            enrollDate: at,
            capacityAccountingMonth,
            capacitySeats,
            // Set when the member starts the plan, exactly as the legacy flow did.
            startDate: null,
            endDate: null,
            hasStarted: false,
            isDeleted: false,
            payment: {
              transactionId: paymentReference,
              amount: pricing.finalAmount,
              currency: PLAN_CURRENCY,
              originalAmount: pricing.originalAmount,
              discountPercent: pricing.discountPercent,
              coinsRedeemed: pricing.coins?.redeemed,
              status: 'Success',
              paidAt: at,
              description: 'Member purchase from the app',
              method: paymentMethod ?? undefined,
              customerName: user.profile?.name ?? null,
              contact: user.phone?.normalized ?? null,
              email: user.profile?.email ?? null,
              updatedAt: at,
            },
            // No `source`: that marks an admin manual enrollment, and this is not one.
            createdBy: user._id,
            updatedBy: user._id,
          },
        ],
        { session },
      );

      // Buying a plan makes the account a client: the role is granted in the
      // same transaction as the enrollment, so one never exists without the
      // other. mergeRoles keeps "user" and the canonical order.
      if (!(user.roles ?? []).includes(ROLE_CLIENT)) {
        await User.updateOne(
          { _id: user._id },
          { $set: { roles: mergeRoles(user.roles, [ROLE_CLIENT]) } },
          { session },
        );
      }

      // Once bought, the cart item is DELETED from the database - the
      // enrollment is now the record of the purchase. Same transaction as the
      // enrollment, so it is never both "in cart" and enrolled, and if either
      // write fails neither happens. A second concurrent purchase of the same
      // item finds nothing to delete and aborts.
      const removed = await CartItem.deleteOne({ _id: item._id, userId, status: 'active' }, { session });
      if (removed.deletedCount !== 1) {
        throw badRequest(ERROR_CODES.CART_ITEM_NOT_ACTIVE, 'This cart item is no longer active');
      }

      // An ambassador code: its one referral, in the same transaction, so an
      // order and its attribution are never one without the other.
      if (coupon?.ambassador) await recordReferralForEnrollment(enrollment._id, { session, at });

      createdId = enrollment._id;
    });
  } finally {
    await session.endSession();
  }

  return { enrolledClientId: String(createdId), pricing, idempotent: false };
};

// Execution logging: start / completion / failure of these operations, tied to the request.
export const addToCart = traced('cart.addToCart', addToCartImpl, { event: 'CART_ADD', describe: (userId, input) => ({ userId: String(userId), coachId: String(input?.coachId ?? ''), planId: String(input?.planId ?? '') }) });
export const removeFromCart = traced('cart.removeFromCart', removeFromCartImpl, { event: 'CART_REMOVE', describe: (userId, cartItemId) => ({ userId: String(userId), cartItemId: String(cartItemId) }) });
export const quoteCartItem = traced('cart.quoteCartItem', quoteCartItemImpl, { event: 'CART_QUOTE', describe: (userId, cartItemId, o = {}) => ({ cartItemId: String(cartItemId), couponId: o.couponId ?? null, couponCode: o.couponCode ?? null, useCoins: Boolean(o.useCoins) }), result: (r) => ({ finalAmount: r?.pricing?.finalAmount, discountAmount: r?.pricing?.discountAmount }) });
export const purchaseCartItem = traced('cart.purchaseCartItem', purchaseCartItemImpl, { event: 'PLAN_PURCHASE', describe: (userId, cartItemId, o = {}) => ({ userId: String(userId), cartItemId: String(cartItemId), paymentReference: o.paymentReference ?? null, paymentMethod: o.paymentMethod ?? null, couponId: o.couponId ?? null, couponCode: o.couponCode ?? null, useCoins: Boolean(o.useCoins) }), result: (r) => (r ? { enrolledClientId: r.enrolledClientId, idempotentReplay: r.idempotent, originalAmount: r.pricing?.originalAmount, finalAmount: r.pricing?.finalAmount, coinsRedeemed: r.pricing?.coins?.redeemed } : { found: false, level: 'warn' }) });
