import { EnrolledClient } from '../models/enrolled-client.model.js';
import Coach from '../models/coach.model.js';
import GogetfitPlan from '../models/gogetfit-plan.model.js';
import User from '../models/user.model.js';
import { businessDayOf } from '../utils/business-date.js';
import { SUCCESS_PAYMENT } from './dashboard-analytics.service.js';

/**
 * Revenue by business type, from the only revenue records the system has:
 * enrollment payments (enrolledclients.payment). Same recognition rule as the
 * dashboard's overall revenue - payment.status 'Success', enrollment not
 * deleted - so the three categories always add up to that figure, and every
 * payment lands in exactly one category:
 *
 *  1. Brand Ambassadors - the order was bought with an ambassador's coupon
 *     (enrolledclients.ambassadorCouponId, set by the backend at purchase; the
 *     same field the ambassador referral is built from).
 *  2. Coaching Plans    - otherwise, the client's FIRST successful purchase.
 *  3. Renewals          - otherwise, any later successful purchase by the same
 *     client (2nd, 3rd, ...). An active, expiring or expired plan is never a
 *     renewal by itself: only another paid purchase is.
 *
 * Purchase order per client: purchase date (enrollDate, else createdAt), then
 * createdAt, then id. Failed/pending payments and deleted enrollments are not
 * purchases, so they neither earn revenue nor move a later purchase into
 * Renewals. Nothing here writes.
 */

export const BUSINESS_TYPES = Object.freeze([
  { key: 'brandAmbassadors', label: 'Brand Ambassadors' },
  { key: 'coachingPlans', label: 'Coaching Plans' },
  { key: 'renewals', label: 'Renewals' },
]);

const purchaseTime = (e) => new Date(e.enrollDate ?? e.createdAt ?? 0).getTime();
const createdTime = (e) => new Date(e.createdAt ?? 0).getTime();
const isRecognized = (e) => !e.isDeleted && e.payment?.status === SUCCESS_PAYMENT && Number.isFinite(Number(e.payment?.amount));

/** Pure: each recognized purchase with its category and its place in the client's history (1 = first). */
export const classifyPurchases = (enrollments) => {
  const byClient = new Map();
  for (const e of enrollments.filter(isRecognized)) {
    const key = String(e.userId);
    if (!byClient.has(key)) byClient.set(key, []);
    byClient.get(key).push(e);
  }
  const out = [];
  for (const list of byClient.values()) {
    list.sort((a, b) => purchaseTime(a) - purchaseTime(b) || createdTime(a) - createdTime(b) || String(a._id).localeCompare(String(b._id)));
    list.forEach((e, i) => {
      const purchaseNumber = i + 1;
      const businessType = e.ambassadorCouponId ? 'brandAmbassadors' : purchaseNumber === 1 ? 'coachingPlans' : 'renewals';
      out.push({ enrollmentId: String(e._id), userId: String(e.userId), purchaseNumber, businessType, viaAmbassador: Boolean(e.ambassadorCouponId), amount: Number(e.payment.amount), currency: e.payment.currency || 'INR' });
    });
  }
  return out;
};

/** Pure: the three categories with revenue, payment count and share of the total (INR). */
export const summarizeByBusinessType = (classified) => {
  const inr = classified.filter((p) => p.currency === 'INR');
  const total = inr.reduce((n, p) => n + p.amount, 0);
  const categories = BUSINESS_TYPES.map(({ key, label }) => {
    const rows = inr.filter((p) => p.businessType === key);
    const revenue = rows.reduce((n, p) => n + p.amount, 0);
    return { key, label, revenue, payments: rows.length, pct: total > 0 ? (revenue / total) * 100 : 0 };
  });
  const otherCurrencies = {};
  for (const p of classified.filter((x) => x.currency !== 'INR')) otherCurrencies[p.currency] = (otherCurrencies[p.currency] ?? 0) + p.amount;
  // New vs Renewal by purchase number alone: 1st purchase = new, 2nd+ = renewal.
  // Every payment is in exactly one side, so new + renewals = totalRevenue; the
  // Brand Ambassador orders inside each side are shown, never added again.
  const side = (rows) => ({
    payments: rows.length,
    revenue: rows.reduce((n, p) => n + p.amount, 0),
    clients: new Set(rows.map((p) => p.userId)).size,
    viaAmbassador: { payments: rows.filter((p) => p.viaAmbassador).length, revenue: rows.filter((p) => p.viaAmbassador).reduce((n, p) => n + p.amount, 0) },
  });
  const newVsRenewal = { newEnrollments: side(inr.filter((p) => p.purchaseNumber === 1)), renewals: side(inr.filter((p) => p.purchaseNumber > 1)) };
  return {
    totalRevenue: total,
    successfulPayments: inr.length,
    categories,
    newVsRenewal,
    renewingClients: new Set(classified.filter((p) => p.purchaseNumber > 1).map((p) => p.userId)).size,
    payingClients: new Set(classified.map((p) => p.userId)).size,
    otherCurrencies,
  };
};

export const getRevenueByBusinessType = async () => {
  const enrollments = await EnrolledClient.find(
    { isDeleted: { $ne: true }, 'payment.status': SUCCESS_PAYMENT },
    { userId: 1, enrollDate: 1, createdAt: 1, isDeleted: 1, ambassadorCouponId: 1, 'payment.status': 1, 'payment.amount': 1, 'payment.currency': 1 },
  ).lean();
  return { generatedAt: new Date().toISOString(), ...summarizeByBusinessType(classifyPurchases(enrollments)) };
};

/**
 * Pure: revenue per purchased plan. Each enrollment's planId is the plan it
 * bought (fixed at purchase), so historical revenue never follows a client's
 * current plan, and the amount is what was actually paid - never the plan's
 * price today. Ranked by revenue, then purchases, then name.
 *
 * @param enrollments lean enrollments (any; unrecognized ones are skipped)
 * @param plansById   Map(planId -> { name, planType, durationWeeks, status })
 */
export const summarizeByPackage = (enrollments, plansById = new Map()) => {
  const byPlan = new Map();
  for (const e of enrollments.filter(isRecognized)) {
    if ((e.payment.currency || 'INR') !== 'INR') continue;
    const key = String(e.planId);
    const row = byPlan.get(key) ?? { planId: key, purchases: 0, revenue: 0 };
    row.purchases += 1;
    row.revenue += Number(e.payment.amount);
    byPlan.set(key, row);
  }
  const total = [...byPlan.values()].reduce((n, r) => n + r.revenue, 0);
  const packages = [...byPlan.values()]
    .map((r) => {
      const plan = plansById.get(r.planId);
      return {
        ...r,
        packageName: plan?.name ?? 'Unknown plan',
        planType: plan?.planType ?? null,
        durationWeeks: plan?.durationWeeks ?? null,
        archived: plan?.status === 'archived',
        pct: total > 0 ? (r.revenue / total) * 100 : 0,
      };
    })
    .sort((a, b) => b.revenue - a.revenue || b.purchases - a.purchases || a.packageName.localeCompare(b.packageName));
  return { totalRevenue: total, successfulPayments: packages.reduce((n, p) => n + p.purchases, 0), packages: packages.map((p, i) => ({ rank: i + 1, ...p })) };
};

export const getRevenueByPackage = async () => {
  const enrollments = await EnrolledClient.find(
    { isDeleted: { $ne: true }, 'payment.status': SUCCESS_PAYMENT },
    { planId: 1, isDeleted: 1, 'payment.status': 1, 'payment.amount': 1, 'payment.currency': 1 },
  ).lean();
  const planIds = [...new Set(enrollments.map((e) => String(e.planId)))];
  const plans = await GogetfitPlan.find({ _id: { $in: planIds } }, { name: 1, planType: 1, durationWeeks: 1, status: 1 }).lean();
  const plansById = new Map(plans.map((p) => [String(p._id), p]));
  return { generatedAt: new Date().toISOString(), ...summarizeByPackage(enrollments, plansById) };
};

/**
 * Pure: revenue and enrollments per coach. The coach is the enrollment's own
 * coachId - set when the plan was bought (or, for migrated rows, from the
 * legacy enrollment's coach) and never rewritten by any later reassignment -
 * so history stays with the coach who had the client then. Enrollments with no
 * resolved coach are grouped as "unassigned", never given to someone else.
 *
 * @param coachesById Map(coachId -> { name, status })
 */
export const summarizeByCoach = (enrollments, coachesById = new Map()) => {
  const byCoach = new Map();
  for (const e of enrollments.filter(isRecognized)) {
    if ((e.payment.currency || 'INR') !== 'INR') continue;
    const key = e.coachId ? String(e.coachId) : null;
    const row = byCoach.get(key) ?? { coachId: key, enrollments: 0, revenue: 0, clients: new Set() };
    row.enrollments += 1;
    row.revenue += Number(e.payment.amount);
    row.clients.add(String(e.userId));
    byCoach.set(key, row);
  }
  const total = [...byCoach.values()].reduce((n, r) => n + r.revenue, 0);
  const all = [...byCoach.values()].map((r) => {
    const coach = r.coachId ? coachesById.get(r.coachId) : null;
    return {
      coachId: r.coachId,
      coachName: r.coachId ? (coach?.name ?? 'Unknown coach') : null,
      coachStatus: coach?.status ?? null,
      enrollments: r.enrollments,
      clients: r.clients.size,
      revenue: r.revenue,
      pct: total > 0 ? (r.revenue / total) * 100 : 0,
    };
  });
  const coaches = all.filter((c) => c.coachId);
  const unassigned = all.find((c) => !c.coachId) ?? null;
  const name = (c) => c.coachName ?? '';
  const byRevenue = [...coaches].sort((a, b) => b.revenue - a.revenue || b.enrollments - a.enrollments || name(a).localeCompare(name(b)));
  const byEnrollments = [...coaches].sort((a, b) => b.enrollments - a.enrollments || b.revenue - a.revenue || name(a).localeCompare(name(b)));
  return {
    totalRevenue: total,
    successfulPayments: all.reduce((n, c) => n + c.enrollments, 0),
    byRevenue: byRevenue.map((c, i) => ({ rank: i + 1, ...c })),
    byEnrollments: byEnrollments.map((c, i) => ({ rank: i + 1, ...c })),
    unassigned: unassigned ? { enrollments: unassigned.enrollments, clients: unassigned.clients, revenue: unassigned.revenue, pct: unassigned.pct } : null,
  };
};

export const getRevenueByCoach = async () => {
  const enrollments = await EnrolledClient.find(
    { isDeleted: { $ne: true }, 'payment.status': SUCCESS_PAYMENT },
    { userId: 1, coachId: 1, isDeleted: 1, 'payment.status': 1, 'payment.amount': 1, 'payment.currency': 1 },
  ).lean();
  const coachIds = [...new Set(enrollments.filter((e) => e.coachId).map((e) => String(e.coachId)))];
  const coaches = await Coach.find({ _id: { $in: coachIds } }, { userId: 1, status: 1 }).lean();
  const users = await User.find({ _id: { $in: coaches.map((c) => c.userId) } }, { 'profile.name': 1 }).lean();
  const nameOf = new Map(users.map((u) => [String(u._id), u.profile?.name ?? null]));
  const coachesById = new Map(coaches.map((c) => [String(c._id), { name: nameOf.get(String(c.userId)) ?? 'Unnamed coach', status: c.status ?? null }]));
  return { generatedAt: new Date().toISOString(), ...summarizeByCoach(enrollments, coachesById) };
};

const growthPct = (current, previous) => (previous > 0 ? ((current - previous) / previous) * 100 : null);
const daysInMonth = (ym) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
const previousMonth = (ym) => {
  const d = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

/**
 * Pure: the Finance Overview KPI cards, on the same recognition rule as every
 * other finance figure (Success, not deleted, INR).
 *
 * "This month" is the IST month to date; its comparison is the SAME days of
 * the previous month (1st..today's day), so a half-finished month is never
 * compared with a whole one. Revenue is dated by payment (paidAt, else the
 * purchase date); new enrollments by purchase date and are first purchases
 * (consistent with New vs Renewal). No refund records exist in the system, so
 * refunds are 0 and reported as such - never estimated.
 */
export const computeFinanceKpis = (enrollments, now = new Date()) => {
  const today = businessDayOf(now);
  const month = today.slice(0, 7);
  const prev = previousMonth(month);
  const prevEnd = `${prev}-${String(Math.min(Number(today.slice(8, 10)), daysInMonth(prev))).padStart(2, '0')}`;
  const inThis = (day) => day >= `${month}-01` && day <= today;
  const inPrev = (day) => day >= `${prev}-01` && day <= prevEnd;

  const withPayment = enrollments.filter((e) => !e.isDeleted && e.payment?.status);
  const recognized = enrollments.filter((e) => isRecognized(e) && (e.payment.currency || 'INR') === 'INR');
  const paidDay = (e) => businessDayOf(e.payment?.paidAt ?? e.enrollDate ?? e.createdAt);
  const sum = (rows) => rows.reduce((n, e) => n + Number(e.payment.amount), 0);

  const thisRows = recognized.filter((e) => inThis(paidDay(e)));
  const prevRows = recognized.filter((e) => inPrev(paidDay(e)));
  const totalRevenue = sum(recognized);
  const thisMonthRevenue = sum(thisRows);
  const prevMonthRevenue = sum(prevRows);

  const firsts = classifyPurchases(enrollments).filter((p) => p.purchaseNumber === 1 && p.currency === 'INR');
  const purchaseDayById = new Map(enrollments.map((e) => [String(e._id), businessDayOf(e.enrollDate ?? e.createdAt)]));
  const newThis = firsts.filter((p) => inThis(purchaseDayById.get(p.enrollmentId))).length;
  const newPrev = firsts.filter((p) => inPrev(purchaseDayById.get(p.enrollmentId))).length;

  const aov = recognized.length ? totalRevenue / recognized.length : 0;
  const aovThis = thisRows.length ? thisMonthRevenue / thisRows.length : 0;
  const aovPrev = prevRows.length ? prevMonthRevenue / prevRows.length : 0;

  return {
    period: { today, monthStart: `${month}-01`, comparisonStart: `${prev}-01`, comparisonEnd: prevEnd },
    totalRevenue,
    thisMonthRevenue,
    lastMonthSamePeriodRevenue: prevMonthRevenue,
    thisMonthGrowthPct: growthPct(thisMonthRevenue, prevMonthRevenue),
    successfulPayments: recognized.length,
    paymentsRecorded: withPayment.length,
    successRatePct: withPayment.length ? (recognized.length / withPayment.length) * 100 : null,
    newEnrollmentsThisMonth: newThis,
    newEnrollmentsLastMonthSamePeriod: newPrev,
    newEnrollmentsGrowthPct: growthPct(newThis, newPrev),
    refundsTotal: 0,
    refundsRecorded: 0,
    averageOrderValue: aov,
    averageOrderValueThisMonth: aovThis,
    averageOrderValueLastMonthSamePeriod: aovPrev,
    aovGrowthPct: aovThis && aovPrev ? growthPct(aovThis, aovPrev) : null,
  };
};

export const getFinanceOverviewKpis = async (now = new Date()) => {
  const enrollments = await EnrolledClient.find(
    { isDeleted: { $ne: true } },
    { userId: 1, enrollDate: 1, createdAt: 1, isDeleted: 1, ambassadorCouponId: 1, 'payment.status': 1, 'payment.amount': 1, 'payment.currency': 1, 'payment.paidAt': 1 },
  ).lean();
  return { generatedAt: now.toISOString(), ...computeFinanceKpis(enrollments, now) };
};

export default { getFinanceOverviewKpis, computeFinanceKpis, getRevenueByBusinessType, getRevenueByPackage, getRevenueByCoach, classifyPurchases, summarizeByBusinessType, summarizeByPackage, summarizeByCoach };
