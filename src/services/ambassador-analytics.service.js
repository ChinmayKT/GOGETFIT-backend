import mongoose from 'mongoose';

import env from '../config/env.js';
import { BrandAmbassadorCoupon, BrandAmbassadorReferral } from '../models/brand-ambassador.model.js';
import { addCalendarDays, startOfBusinessDay } from '../utils/business-date.js';
import { SUCCESS_PAYMENT } from './dashboard-analytics.service.js';

/**
 * Brand Ambassador Analytics (admin, read-only). Built only on the existing
 * attribution: an order bought with an ambassador's coupon carries
 * enrolledclients.ambassadorCouponId, and its one referral (unique orderId) is
 * in brand_ambassador_referrals. Nothing here writes, and no second coupon or
 * referral record exists.
 *
 * Definitions (every figure, every filter, the same records):
 *  - Coupon use            = one attributed order (one referral), any status.
 *  - Unique coupon users   = distinct referredUserId.
 *  - Attributed enrollment = a coupon use whose enrollment is not cancelled
 *                            (deleted / missing order).
 *  - Paid enrollment       = attributed enrollment whose order payment is
 *                            'Success' - the Finance revenue rule.
 *  - Revenue               = the order's paid amount over paid enrollments only.
 *                            No refund records exist; a deleted enrollment is the
 *                            only reversal, and it earns nothing.
 *  - Discount granted      = discountAmount over paid enrollments.
 *
 * Share activity is not tracked for ambassador cards (the app sends no share
 * event), so it is reported as untracked rather than estimated, and no
 * share-to-coupon rate is computed.
 */

export const ENROLLMENT_STATUSES = ['active', 'notStarted', 'stopped', 'cancelled'];

/** Pure: the enrollment's state from its order (null order = cancelled). */
export const enrollmentStatusOf = (order) => {
  if (!order || order.isDeleted) return 'cancelled';
  if (order.stoppedAt) return 'stopped';
  if (order.hasStarted) return 'active';
  return 'notStarted';
};

const ORDER_LOOKUP = [
  {
    $lookup: {
      from: 'enrolledclients',
      localField: 'orderId',
      foreignField: '_id',
      as: 'order',
      pipeline: [{ $project: { isDeleted: 1, stoppedAt: 1, hasStarted: 1, 'payment.status': 1, 'payment.amount': 1 } }],
    },
  },
  { $unwind: { path: '$order', preserveNullAndEmptyArrays: true } },
];

/** The same rules as enrollmentStatusOf, inside the pipeline. */
const DERIVED = {
  $addFields: {
    enrollmentStatus: {
      $switch: {
        branches: [
          { case: { $or: [{ $eq: [{ $type: '$order' }, 'missing'] }, { $eq: ['$order.isDeleted', true] }] }, then: 'cancelled' },
          { case: { $gt: [{ $ifNull: ['$order.stoppedAt', null] }, null] }, then: 'stopped' },
          { case: { $eq: ['$order.hasStarted', true] }, then: 'active' },
        ],
        default: 'notStarted',
      },
    },
    // The order is the source of truth for payment; the referral snapshot covers a missing order.
    payStatus: { $ifNull: ['$order.payment.status', { $ifNull: ['$paymentStatus', 'Unknown'] }] },
    amount: { $ifNull: ['$order.payment.amount', '$finalPaidAmount'] },
    day: { $dateToString: { date: '$purchasedAt', format: '%Y-%m-%d', timezone: env.businessTimezone } },
  },
};

const IS_ENROLLED = { $ne: ['$enrollmentStatus', 'cancelled'] };
const IS_PAID = { $and: [IS_ENROLLED, { $eq: ['$payStatus', SUCCESS_PAYMENT] }] };
const IS_PENDING = { $and: [IS_ENROLLED, { $eq: ['$payStatus', 'Pending'] }] };
const count = (cond) => ({ $sum: { $cond: [cond, 1, 0] } });

const METRICS = {
  uses: { $sum: 1 },
  users: { $addToSet: '$referredUserId' },
  enrollments: count(IS_ENROLLED),
  paid: count(IS_PAID),
  pending: count(IS_PENDING),
  cancelled: count({ $eq: ['$enrollmentStatus', 'cancelled'] }),
  revenue: { $sum: { $cond: [IS_PAID, '$amount', 0] } },
  discount: { $sum: { $cond: [IS_PAID, '$discountAmount', 0] } },
};

const ZERO = { couponUses: 0, uniqueCouponUsers: 0, enrollments: 0, paidEnrollments: 0, pendingEnrollments: 0, cancelledEnrollments: 0, revenue: 0, discountGranted: 0 };

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 10000) / 100 : null);

const toMetrics = (g) => {
  if (!g) return { ...ZERO, couponEnrollmentRate: null, paidEnrollmentRate: null };
  const m = {
    couponUses: g.uses,
    uniqueCouponUsers: g.users.length,
    enrollments: g.enrollments,
    paidEnrollments: g.paid,
    pendingEnrollments: g.pending,
    cancelledEnrollments: g.cancelled,
    revenue: g.revenue,
    discountGranted: g.discount,
  };
  return { ...m, couponEnrollmentRate: pct(m.enrollments, m.uniqueCouponUsers), paidEnrollmentRate: pct(m.paidEnrollments, m.enrollments) };
};

const oid = (id) => new mongoose.Types.ObjectId(id);

/**
 * GET /admin/ambassador-analytics. [from]/[to] are inclusive business days
 * (env.businessTimezone); every filter applies to every figure.
 */
export const getAmbassadorAnalytics = async (q) => {
  const { from, to } = q;
  const pre = {
    purchasedAt: { $gte: startOfBusinessDay(from), $lt: startOfBusinessDay(addCalendarDays(to, 1)) },
  };
  if (q.ambassadorId) pre.ambassadorCouponId = oid(q.ambassadorId);
  if (q.couponCode) pre.couponCode = q.couponCode;
  if (q.planId) pre.planId = oid(q.planId);

  const post = {};
  if (q.enrollmentStatus) post.enrollmentStatus = q.enrollmentStatus;
  if (q.paymentStatus) post.payStatus = q.paymentStatus;

  const rosterMatch = {};
  if (q.ambassadorId) rosterMatch._id = oid(q.ambassadorId);
  if (q.couponCode) rosterMatch.couponCode = q.couponCode;

  const [[facets], roster, planOptions] = await Promise.all([
    BrandAmbassadorReferral.aggregate([
      { $match: pre },
      ...ORDER_LOOKUP,
      DERIVED,
      ...(Object.keys(post).length ? [{ $match: post }] : []),
      {
        $facet: {
          totals: [{ $group: { _id: null, ...METRICS } }],
          byAmbassador: [{ $group: { _id: '$ambassadorCouponId', ...METRICS } }],
          daily: [{ $group: { _id: '$day', ...METRICS } }, { $sort: { _id: 1 } }],
          byPlan: [{ $group: { _id: '$planId', name: { $last: '$planNameSnapshot' }, ...METRICS } }],
          byStatus: [{ $group: { _id: { enrollmentStatus: '$enrollmentStatus', paymentStatus: '$payStatus' }, count: { $sum: 1 } } }],
        },
      },
    ]),
    BrandAmbassadorCoupon.aggregate([
      { $match: rosterMatch },
      { $lookup: { from: 'users', localField: 'userId', foreignField: '_id', as: 'user', pipeline: [{ $project: { 'profile.name': 1, 'profile.profilePicture': 1 } }] } },
      { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
      { $project: { couponCode: 1, status: 1, createdAt: 1, name: '$user.profile.name', profilePicture: '$user.profile.profilePicture' } },
    ]),
    BrandAmbassadorReferral.aggregate([
      { $group: { _id: '$planId', name: { $last: '$planNameSnapshot' } } },
      { $sort: { name: 1 } },
    ]),
  ]);

  const byAmbassador = new Map(facets.byAmbassador.map((g) => [String(g._id), g]));
  const ambassadors = roster
    .map((a) => ({
      id: String(a._id),
      name: a.name ?? null,
      profilePicture: a.profilePicture ?? null,
      couponCode: a.couponCode,
      status: a.status === 'active' ? 'Active' : 'Inactive',
      registeredAt: a.createdAt ? new Date(a.createdAt).toISOString() : null,
      ...toMetrics(byAmbassador.get(String(a._id))),
    }))
    .sort((a, b) => b.enrollments - a.enrollments || b.revenue - a.revenue || String(a.name ?? '').localeCompare(String(b.name ?? '')));

  return {
    range: { from, to, timezone: env.businessTimezone },
    share: { tracked: false, reason: 'The app does not send share events for Brand Ambassador cards yet.' },
    totals: {
      totalAmbassadors: roster.length,
      activeAmbassadors: roster.filter((a) => a.status === 'active').length,
      ambassadorsWithCouponUse: facets.byAmbassador.length,
      ...toMetrics(facets.totals[0]),
    },
    ambassadors,
    daily: facets.daily.map((g) => ({ day: g._id, ...toMetrics(g) })),
    plans: facets.byPlan.map((g) => ({ id: String(g._id), name: g.name, ...toMetrics(g) })).sort((a, b) => b.revenue - a.revenue),
    statusBreakdown: facets.byStatus.map((g) => ({ ...g._id, count: g.count })),
    planOptions: planOptions.map((p) => ({ id: String(p._id), name: p.name })),
  };
};
