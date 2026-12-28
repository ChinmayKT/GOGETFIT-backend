import env from '../config/env.js';
import User from '../models/user.model.js';
import { EnrolledClient, enrollmentLifecycle, enrollmentSeats } from '../models/enrolled-client.model.js';
import { businessDayOf } from '../utils/business-date.js';

/**
 * Admin Portal dashboard analytics, from the records themselves - two reads:
 *
 *  - users: one account per phone number, created the first time someone
 *    enters their number and verifies the OTP (or by migration / the admin).
 *    Every account counts - bought a plan or not - exactly as the Admin
 *    Portal's user list counts them. Growth is by the account's creation
 *    month; migrated accounts carry their migration date (the legacy sign-up
 *    date was not migrated).
 *  - enrolledclients (not deleted): one row per plan purchase. Distinct userId
 *    = clients; rows = enrollments; payment.status 'Success' amounts = revenue;
 *    enrollmentLifecycle (IST calendar days, end inclusive) = plan status.
 *
 * Months are IST business months (YYYY-MM). Nothing here writes.
 */

export const SUCCESS_PAYMENT = 'Success';
export const DEFAULT_MONTHS = 12;
export const MAX_MONTHS = 36;

/** Dashboard status buckets from the app's lifecycle. Deleted enrollments are left out. */
export const PLAN_STATUS_BUCKETS = Object.freeze({
  active: 'active',
  scheduled: 'active', // started by the coach, first official day still ahead: Active from Start Plan (one rule everywhere)
  not_started: 'pending', // bought, not started by the coach yet
  completed: 'completed', // its last day is over (the plan has expired)
  stopped: 'stopped', // ended early by the coach
});

const monthOf = (date) => (date ? businessDayOf(date).slice(0, 7) : null);

/** The last [count] IST months, oldest first, ending with the month of [now]. */
export const monthWindow = (now = new Date(), count = DEFAULT_MONTHS) => {
  const [year, month] = monthOf(now).split('-').map(Number);
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(Date.UTC(year, month - 1 - (count - 1 - i), 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  });
};

/** When the purchase happened: enrollDate, else the document's creation. */
const purchaseDate = (e) => e.enrollDate ?? e.createdAt ?? null;
/** When the money was received: payment.paidAt, else the purchase date. */
const paymentDate = (e) => e.payment?.paidAt ?? purchaseDate(e);
const isSuccessfulPayment = (e) => e.payment?.status === SUCCESS_PAYMENT && Number.isFinite(Number(e.payment?.amount));

/**
 * Pure: every figure from the two row sets. Exported so the rules are tested
 * without a database.
 *
 * @param totalUsers   every user account
 * @param signupsByMonth { 'YYYY-MM': accounts created that IST month }
 * @param enrollments lean enrollments that are not deleted
 */
export const computeDashboardAnalytics = ({ totalUsers = 0, signupsByMonth = {}, enrollments, now = new Date(), months = DEFAULT_MONTHS }) => {
  const window = monthWindow(now, months);
  const inWindow = new Set(window);

  const paid = enrollments.filter(isSuccessfulPayment);
  const revenueByCurrency = {};
  for (const e of paid) {
    const currency = e.payment.currency || 'INR';
    revenueByCurrency[currency] = (revenueByCurrency[currency] ?? 0) + Number(e.payment.amount);
  }

  const statusCounts = { active: 0, pending: 0, completed: 0, stopped: 0 };
  for (const e of enrollments) {
    const bucket = PLAN_STATUS_BUCKETS[enrollmentLifecycle(e, now)];
    if (bucket) statusCounts[bucket] += 1;
  }

  const newUsers = Object.fromEntries(window.map((m) => [m, signupsByMonth[m] ?? 0]));
  // Accounts created after the window's last month cannot exist; the rest are earlier.
  let running = totalUsers - window.reduce((n, m) => n + newUsers[m], 0);

  // Clients over time: a member becomes a client in the IST month of their
  // first (not deleted) plan purchase.
  const firstPurchase = new Map();
  for (const e of enrollments) {
    const key = String(e.userId);
    const at = purchaseDate(e);
    if (at && (!firstPurchase.has(key) || at < firstPurchase.get(key))) firstPurchase.set(key, at);
  }
  const newClients = Object.fromEntries(window.map((m) => [m, 0]));
  let clientsRunning = 0;
  for (const at of firstPurchase.values()) {
    const m = monthOf(at);
    if (inWindow.has(m)) newClients[m] += 1;
    else if (m < window[0]) clientsRunning += 1;
  }

  const userGrowth = window.map((month) => {
    running += newUsers[month];
    clientsRunning += newClients[month];
    return { month, newUsers: newUsers[month], totalUsers: running, newClients: newClients[month], totalClients: clientsRunning };
  });

  const enrollmentsByMonth = Object.fromEntries(window.map((m) => [m, 0]));
  for (const e of enrollments) {
    const m = monthOf(purchaseDate(e));
    if (inWindow.has(m)) enrollmentsByMonth[m] += enrollmentSeats(e); // As totalEnrollments: seats.
  }

  const revenueByMonth = Object.fromEntries(window.map((m) => [m, { revenue: 0, payments: 0 }]));
  for (const e of paid) {
    const m = monthOf(paymentDate(e));
    if (inWindow.has(m)) {
      revenueByMonth[m].revenue += Number(e.payment.amount);
      revenueByMonth[m].payments += 1;
    }
  }

  return {
    generatedAt: now.toISOString(),
    timezoneMonths: window,
    kpis: {
      totalAppUsers: totalUsers,
      totalClients: new Set(enrollments.map((e) => String(e.userId))).size,
      // In seats, as the coach's count: a 4-person purchase is 4 enrollments.
      totalEnrollments: enrollments.reduce((n, e) => n + enrollmentSeats(e), 0),
      activePlans: statusCounts.active,
      overallRevenue: revenueByCurrency.INR ?? 0,
      revenueByCurrency,
      successfulPayments: paid.length,
    },
    userGrowth,
    enrollmentTrends: window.map((month) => ({ month, enrollments: enrollmentsByMonth[month] })),
    revenueTrends: window.map((month) => ({ month, ...revenueByMonth[month] })),
    planStatus: statusCounts,
  };
};

export const getDashboardAnalytics = async ({ now = new Date(), months = DEFAULT_MONTHS } = {}) => {
  const [totalUsers, signups, enrollments] = await Promise.all([
    User.countDocuments({}),
    User.aggregate([
      { $group: { _id: { $dateToString: { date: '$createdAt', format: '%Y-%m', timezone: env.businessTimezone } }, count: { $sum: 1 } } },
    ]),
    EnrolledClient.find(
      { isDeleted: { $ne: true } },
      {
        userId: 1, enrollDate: 1, createdAt: 1, isDeleted: 1, stoppedAt: 1, hasStarted: 1, startDate: 1, endDate: 1, capacitySeats: 1,
        'payment.status': 1, 'payment.amount': 1, 'payment.currency': 1, 'payment.paidAt': 1,
      },
    ).lean(),
  ]);
  const signupsByMonth = Object.fromEntries(signups.filter((r) => r._id).map((r) => [r._id, r.count]));
  return computeDashboardAnalytics({ totalUsers, signupsByMonth, enrollments, now, months });
};

export default { getDashboardAnalytics, computeDashboardAnalytics };
