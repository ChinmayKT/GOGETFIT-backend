import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyPurchases, summarizeByBusinessType } from '../../src/services/finance-revenue.service.js';

/**
 * Revenue by business type: first purchase = Coaching Plans, every later
 * purchase = Renewals, an ambassador-coupon order = Brand Ambassadors; only
 * successful, non-deleted payments are purchases; each lands in one category.
 */
let seq = 0;
const order = (userId, day, over = {}) => {
  seq += 1;
  return { _id: `e${String(seq).padStart(3, '0')}`, userId, enrollDate: new Date(`${day}T00:00:00+05:30`), createdAt: new Date(`${day}T00:00:00+05:30`), ambassadorCouponId: null, isDeleted: false, payment: { status: 'Success', amount: 5000, currency: 'INR' }, ...over };
};
const typeOf = (classified, id) => classified.find((p) => p.enrollmentId === id)?.businessType;

test('first purchase is Coaching Plans; second and third are Renewals', () => {
  const [a, b, c] = [order('u1', '2026-01-01'), order('u1', '2026-04-01'), order('u1', '2026-07-01')];
  const r = classifyPurchases([c, a, b]); // input order does not matter
  assert.equal(typeOf(r, a._id), 'coachingPlans');
  assert.equal(typeOf(r, b._id), 'renewals');
  assert.equal(typeOf(r, c._id), 'renewals');
  assert.deepEqual(r.map((p) => p.purchaseNumber).sort(), [1, 2, 3]);
});

test('an ambassador-coupon order is Brand Ambassadors, and still counts in the purchase history', () => {
  const first = order('u2', '2026-01-01', { ambassadorCouponId: 'ba1' });
  const second = order('u2', '2026-05-01');
  const r = classifyPurchases([first, second]);
  assert.equal(typeOf(r, first._id), 'brandAmbassadors');
  assert.equal(typeOf(r, second._id), 'renewals', 'the client had already bought once (through the ambassador)');
});

test('failed, pending and deleted purchases are excluded and do not make a later purchase a renewal', () => {
  const failed = order('u3', '2026-01-01', { payment: { status: 'Failed', amount: 5000, currency: 'INR' } });
  const pending = order('u3', '2026-02-01', { payment: { status: 'Pending', amount: 5000, currency: 'INR' } });
  const deleted = order('u3', '2026-03-01', { isDeleted: true });
  const real = order('u3', '2026-04-01');
  const r = classifyPurchases([failed, pending, deleted, real]);
  assert.equal(r.length, 1);
  assert.equal(typeOf(r, real._id), 'coachingPlans');
});

test('a client who only has an active or expired plan is never a renewal', () => {
  const only = order('u4', '2025-01-01'); // long expired, never bought again
  const r = classifyPurchases([only]);
  assert.equal(typeOf(r, only._id), 'coachingPlans');
});

test('same-day purchases are ordered by creation, then id - deterministic', () => {
  const a = order('u5', '2026-06-01', { createdAt: new Date('2026-06-01T05:00:00Z') });
  const b = order('u5', '2026-06-01', { createdAt: new Date('2026-06-01T09:00:00Z') });
  const r = classifyPurchases([b, a]);
  assert.equal(typeOf(r, a._id), 'coachingPlans');
  assert.equal(typeOf(r, b._id), 'renewals');
});

test('summary: three categories that add up to the total, each payment once', () => {
  const rows = [
    order('u6', '2026-01-01', { payment: { status: 'Success', amount: 4999, currency: 'INR' } }),
    order('u6', '2026-04-01', { payment: { status: 'Success', amount: 12999, currency: 'INR' } }),
    order('u7', '2026-02-01', { ambassadorCouponId: 'ba1', payment: { status: 'Success', amount: 4499, currency: 'INR' } }),
    order('u8', '2026-03-01', { payment: { status: 'Failed', amount: 9999, currency: 'INR' } }),
  ];
  const s = summarizeByBusinessType(classifyPurchases(rows));
  assert.equal(s.totalRevenue, 4999 + 12999 + 4499);
  assert.equal(s.successfulPayments, 3);
  assert.deepEqual(s.categories.map((c) => [c.key, c.revenue, c.payments]), [['brandAmbassadors', 4499, 1], ['coachingPlans', 4999, 1], ['renewals', 12999, 1]]);
  assert.equal(s.categories.reduce((n, c) => n + c.revenue, 0), s.totalRevenue);
  assert.ok(Math.abs(s.categories.reduce((n, c) => n + c.pct, 0) - 100) < 1e-9);
  assert.equal(s.renewingClients, 1);
  assert.equal(s.payingClients, 2);
});

// ── Revenue by package ─────────────────────────────────────────────────────────
import { summarizeByPackage } from '../../src/services/finance-revenue.service.js';

const plans = new Map([
  ['p12', { name: '12 Months', planType: 'Enrollment', durationWeeks: 48, status: 'active' }],
  ['p3', { name: '3 Months', planType: 'Enrollment', durationWeeks: 12, status: 'active' }],
  ['pOld', { name: 'Old Plan', planType: 'Enrollment', durationWeeks: 12, status: 'archived' }],
]);
const buy = (planId, amount, over = {}) => order('ux', '2026-05-01', { planId, payment: { status: 'Success', amount, currency: 'INR' }, ...over });

test('packages: ranked by revenue (not purchases), same plan aggregated, different plans separate', () => {
  const r = summarizeByPackage([
    buy('p3', 4999), buy('p3', 4999), buy('p3', 4999), // 3 purchases, ₹14,997
    buy('p12', 19999), // 1 purchase, ₹19,999 -> ranks first
    buy('pOld', 3000),
  ], plans);
  assert.deepEqual(r.packages.map((p) => [p.rank, p.packageName, p.purchases, p.revenue]), [
    [1, '12 Months', 1, 19999],
    [2, '3 Months', 3, 14997],
    [3, 'Old Plan', 1, 3000],
  ]);
  assert.equal(r.packages[2].archived, true, 'an archived plan keeps its history');
});

test('packages: actual amounts paid, failed/pending/deleted excluded, totals reconcile', () => {
  const r = summarizeByPackage([
    buy('p3', 3999), // discounted - the amount actually paid, not the plan price
    buy('p3', 4999, { payment: { status: 'Failed', amount: 4999, currency: 'INR' } }),
    buy('p3', 4999, { payment: { status: 'Pending', amount: 4999, currency: 'INR' } }),
    buy('p12', 19999, { isDeleted: true }),
  ], plans);
  assert.deepEqual(r.packages.map((p) => [p.packageName, p.purchases, p.revenue]), [['3 Months', 1, 3999]]);
  assert.equal(r.totalRevenue, 3999);
  assert.equal(r.successfulPayments, 1);
  assert.equal(r.packages.reduce((n, p) => n + p.pct, 0), 100);
});

// ── Revenue by coach, new vs renewal ──────────────────────────────────────────
import { summarizeByCoach } from '../../src/services/finance-revenue.service.js';

const coaches = new Map([['cA', { name: 'Prajwal A T', status: 'active' }], ['cB', { name: 'Siri Shankar C', status: 'active' }]]);
const sale = (userId, coachId, amount, over = {}) => order(userId, '2026-05-01', { coachId, payment: { status: 'Success', amount, currency: 'INR' }, ...over });

test('coaches: revenue and enrollments from the enrollment\'s own coach; two rankings; unassigned kept apart', () => {
  const r = summarizeByCoach([
    sale('u1', 'cA', 4999), sale('u2', 'cA', 4999), sale('u3', 'cA', 4999), // A: 3 enrollments, ₹14,997
    sale('u4', 'cB', 19999), // B: 1 enrollment, ₹19,999
    sale('u5', null, 4999), // no resolved coach
    sale('u6', 'cB', 9999, { payment: { status: 'Failed', amount: 9999, currency: 'INR' } }),
    sale('u7', 'cA', 9999, { isDeleted: true }),
  ], coaches);
  assert.deepEqual(r.byRevenue.map((c) => [c.rank, c.coachName, c.enrollments, c.revenue]), [[1, 'Siri Shankar C', 1, 19999], [2, 'Prajwal A T', 3, 14997]]);
  assert.deepEqual(r.byEnrollments.map((c) => [c.rank, c.coachName]), [[1, 'Prajwal A T'], [2, 'Siri Shankar C']]);
  assert.deepEqual(r.unassigned, { enrollments: 1, clients: 1, revenue: 4999, pct: (4999 / 39995) * 100 });
  assert.equal(r.totalRevenue, 39995, 'coaches + unassigned = all recognized revenue');
  assert.equal(r.successfulPayments, 5);
});

test('new vs renewal: by purchase number, totals reconcile, ambassador orders shown inside, never added twice', () => {
  const s = summarizeByBusinessType(classifyPurchases([
    order('n1', '2026-01-01', { ambassadorCouponId: 'ba', payment: { status: 'Success', amount: 4499, currency: 'INR' } }), // 1st, via BA
    order('n1', '2026-04-01', { payment: { status: 'Success', amount: 12999, currency: 'INR' } }), // 2nd
    order('n2', '2026-02-01', { payment: { status: 'Success', amount: 4999, currency: 'INR' } }), // 1st
    order('n2', '2026-06-01', { ambassadorCouponId: 'ba', payment: { status: 'Success', amount: 4499, currency: 'INR' } }), // 2nd, via BA
  ]));
  const { newEnrollments: n, renewals: r } = s.newVsRenewal;
  assert.deepEqual([n.payments, n.revenue, n.clients, n.viaAmbassador], [2, 9498, 2, { payments: 1, revenue: 4499 }]);
  assert.deepEqual([r.payments, r.revenue, r.clients, r.viaAmbassador], [2, 17498, 2, { payments: 1, revenue: 4499 }]);
  assert.equal(n.revenue + r.revenue, s.totalRevenue);
  const ba = s.categories.find((c) => c.key === 'brandAmbassadors');
  assert.equal(ba.revenue, n.viaAmbassador.revenue + r.viaAmbassador.revenue, 'the BA figure is the same money, split by position - not extra');
});

// ── Finance Overview KPIs ─────────────────────────────────────────────────────
import { computeFinanceKpis } from '../../src/services/finance-revenue.service.js';

test('overview KPIs: all-time total, month-to-date vs the same days last month, first purchases, AOV, refunds 0', () => {
  const now = new Date('2026-12-03T06:30:00.000Z'); // 3 Dec IST
  const pay = (userId, day, amount, over = {}) => order(userId, day, { payment: { status: 'Success', amount, currency: 'INR', paidAt: new Date(`${day}T10:00:00+05:30`) }, ...over });
  const rows = [
    pay('k1', '2025-06-01', 4999), // old - total only
    pay('k1', '2026-12-02', 12999), // this month, renewal
    pay('k2', '2026-12-01', 4999), // this month, first purchase
    pay('k3', '2026-11-02', 4999), // last month, within days 1-3 -> comparison, first purchase
    pay('k4', '2026-11-20', 9999), // last month, after day 3 -> not compared
    pay('k5', '2026-12-02', 4999, { payment: { status: 'Failed', amount: 4999, currency: 'INR', paidAt: new Date('2026-12-02T10:00:00+05:30') } }),
  ];
  const k = computeFinanceKpis(rows, now);
  assert.equal(k.totalRevenue, 4999 + 12999 + 4999 + 4999 + 9999);
  assert.equal(k.thisMonthRevenue, 17998);
  assert.equal(k.lastMonthSamePeriodRevenue, 4999);
  assert.equal(k.period.comparisonEnd, '2026-11-03');
  assert.equal(k.successfulPayments, 5);
  assert.equal(k.paymentsRecorded, 6);
  assert.equal(k.successRatePct, (5 / 6) * 100);
  assert.equal(k.newEnrollmentsThisMonth, 1, 'k2 only - k1 bought before');
  assert.equal(k.newEnrollmentsLastMonthSamePeriod, 1);
  assert.equal(k.averageOrderValue, k.totalRevenue / 5);
  assert.equal(k.averageOrderValueThisMonth, 8999);
  assert.equal(k.refundsTotal, 0);
});

test('overview KPIs: no comparison figure when last month had nothing (growth is null, not -100% or infinity)', () => {
  const k = computeFinanceKpis([], new Date('2026-12-03T06:30:00.000Z'));
  assert.equal(k.thisMonthGrowthPct, null);
  assert.equal(k.successRatePct, null);
  assert.equal(k.aovGrowthPct, null);
});
