import test from 'node:test';
import assert from 'node:assert/strict';

import { computeDashboardAnalytics, monthWindow } from '../../src/services/dashboard-analytics.service.js';

/**
 * The dashboard rules on fixed rows and a fixed "today" (2026-12-03 IST):
 * clients vs enrollments, active plans by the app lifecycle, revenue from
 * successful payments only, every user account, IST months.
 */
const now = new Date('2026-12-03T06:30:00.000Z'); // 12:00 IST
const ist = (day) => new Date(`${day}T00:00:00+05:30`);
const paid = (amount, paidAt, status = 'Success') => ({ status, amount, currency: 'INR', paidAt: paidAt ? ist(paidAt) : null });
const enrollment = (userId, over = {}) => ({ userId, enrollDate: ist('2026-11-10'), hasStarted: false, startDate: null, endDate: null, payment: paid(4999, '2026-11-10'), ...over });
const started = (start, end) => ({ hasStarted: true, startDate: ist(start), endDate: ist(end) });

test('one client buying 3 plans is 1 client and 3 enrollments', () => {
  const r = computeDashboardAnalytics({ totalUsers: 0, signupsByMonth: {}, enrollments: [enrollment('u1'), enrollment('u1'), enrollment('u1')], now });
  assert.equal(r.kpis.totalClients, 1);
  assert.equal(r.kpis.totalEnrollments, 3);
});

test('active plans follow the lifecycle: Active from Start Plan (also while day 1 is ahead), Pending until then; expired are not active; each active plan counts', () => {
  const r = computeDashboardAnalytics({
    now,
    totalUsers: 0,
    signupsByMonth: {},
    enrollments: [
      enrollment('u1', started('2026-09-01', '2026-11-30')), // expired yesterday-ish -> completed
      enrollment('u2', started('2026-12-04', '2027-02-25')), // started by the coach, day 1 tomorrow -> scheduled (active)
      enrollment('u3', started('2026-11-01', '2027-01-24')), // active
      enrollment('u3', started('2026-12-01', '2027-02-23')), // second active plan of the same client
      enrollment('u4', started('2026-12-03', '2026-12-03')), // last day is today -> active (end inclusive)
      enrollment('u5'), // bought, not started -> pending
      enrollment('u6', { ...started('2026-11-01', '2027-01-24'), stoppedAt: ist('2026-11-20') }), // stopped
    ],
  });
  assert.equal(r.kpis.activePlans, 4);
  assert.deepEqual(r.planStatus, { active: 4, pending: 1, completed: 1, stopped: 1 });
});

test('revenue counts successful payments only, in INR, by payment month', () => {
  const r = computeDashboardAnalytics({
    now,
    totalUsers: 0,
    signupsByMonth: {},
    enrollments: [
      enrollment('u1', { payment: paid(4999, '2026-11-10') }),
      enrollment('u2', { payment: paid(12999, '2026-12-01') }),
      enrollment('u3', { payment: paid(8000, '2026-12-01', 'Failed') }),
      enrollment('u4', { payment: paid(8000, '2026-12-01', 'Pending') }),
      enrollment('u5', { payment: undefined }),
    ],
  });
  assert.equal(r.kpis.overallRevenue, 17998);
  assert.equal(r.kpis.successfulPayments, 2);
  const byMonth = Object.fromEntries(r.revenueTrends.map((x) => [x.month, x.revenue]));
  assert.equal(byMonth['2026-11'], 4999);
  assert.equal(byMonth['2026-12'], 12999);
  assert.equal(r.revenueTrends.reduce((n, x) => n + x.revenue, 0), r.kpis.overallRevenue, 'months add up to the all-time figure when all payments are in the window');
  assert.equal(r.kpis.totalEnrollments, 5, 'every enrollment still counts as a purchase');
});

test('all-time figures are not limited to the chart window', () => {
  const r = computeDashboardAnalytics({ now, months: 3, totalUsers: 0, signupsByMonth: {}, enrollments: [enrollment('u1', { enrollDate: ist('2024-01-05'), payment: paid(4999, '2024-01-05') })] });
  assert.equal(r.kpis.overallRevenue, 4999);
  assert.equal(r.kpis.totalEnrollments, 1);
  assert.equal(r.revenueTrends.reduce((n, x) => n + x.revenue, 0), 0);
});

test('app users: every account; growth by IST creation month with a running total that includes earlier accounts', () => {
  const r = computeDashboardAnalytics({
    now,
    months: 3,
    enrollments: [],
    totalUsers: 78,
    signupsByMonth: { '2025-05': 60, '2026-11': 10, '2026-12': 8 },
  });
  assert.equal(r.kpis.totalAppUsers, 78, 'every user account, bought a plan or not');
  assert.deepEqual(r.userGrowth.map(({ month, newUsers, totalUsers }) => ({ month, newUsers, totalUsers })), [
    { month: '2026-10', newUsers: 0, totalUsers: 60 },
    { month: '2026-11', newUsers: 10, totalUsers: 70 },
    { month: '2026-12', newUsers: 8, totalUsers: 78 },
  ]);
});

test('monthWindow: the last N IST months ending with the current one, across a year boundary', () => {
  assert.deepEqual(monthWindow(new Date('2027-01-15T00:00:00Z'), 3), ['2026-11', '2026-12', '2027-01']);
  assert.deepEqual(monthWindow(new Date('2026-12-31T19:00:00Z'), 1), ['2027-01'], '00:30 IST on 1 Jan is already January');
});

test('client growth: a member becomes a client in the IST month of their first purchase, counted once', () => {
  const r = computeDashboardAnalytics({
    now,
    months: 3,
    totalUsers: 4,
    signupsByMonth: {},
    enrollments: [
      enrollment('a', { enrollDate: ist('2025-03-01') }), // client before the window
      enrollment('a', { enrollDate: ist('2026-11-05') }), // a's second plan - not a new client
      enrollment('b', { enrollDate: ist('2026-11-20') }),
      enrollment('b', { enrollDate: ist('2026-12-01') }),
      enrollment('c', { enrollDate: ist('2026-12-02') }),
    ],
  });
  assert.deepEqual(r.userGrowth.map(({ month, newClients, totalClients }) => ({ month, newClients, totalClients })), [
    { month: '2026-10', newClients: 0, totalClients: 1 },
    { month: '2026-11', newClients: 1, totalClients: 2 },
    { month: '2026-12', newClients: 1, totalClients: 3 },
  ]);
  assert.equal(r.userGrowth.at(-1).totalClients, r.kpis.totalClients);
});
