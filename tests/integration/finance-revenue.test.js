import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import EnrolledClient from '../../src/models/enrolled-client.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import Coach from '../../src/models/coach.model.js';
import User from '../../src/models/user.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * GET /api/admin/finance/revenue/business-types against gogetfit_test: admin
 * only, the three categories from real rows, and the same total as the
 * dashboard's overall revenue.
 */
let server;
let adminToken;
const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
let seq = 0;
const seedUser = (roles = ['user', 'client']) => {
  seq += 1;
  const phone = `91820000${String(seq).padStart(4, '0')}`;
  return User.create({ phone: { raw: phone, normalized: phone }, profile: { name: `F${seq}` }, roles, status: 'active' });
};
const insert = (userId, day, over = {}) =>
  EnrolledClient.collection.insertOne({
    userId, planId: new mongoose.Types.ObjectId(), enrollDate: new Date(`${day}T00:00:00+05:30`), createdAt: new Date(`${day}T00:00:00+05:30`),
    isDeleted: false, ambassadorCouponId: null, hasStarted: false, startDate: null, endDate: null,
    payment: { status: 'Success', amount: 5000, currency: 'INR', paidAt: new Date(`${day}T00:00:00+05:30`) },
    ...over,
  });

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});
beforeEach(async () => {
  await clearTestDb();
  adminToken = tokenFor(await seedUser(['user', 'admin']));
});
after(async () => {
  await server?.close();
  await disconnectTestDb();
});

test('admin only', async () => {
  assert.equal((await server.request('GET', '/api/admin/finance/revenue/business-types', { token: tokenFor(await seedUser()) })).status, 403);
});

test('three categories from real rows; totals match the dashboard overall revenue', async () => {
  const [a, b, c] = [await seedUser(), await seedUser(), await seedUser()];
  await insert(a._id, '2026-01-10', { payment: { status: 'Success', amount: 4999, currency: 'INR' } }); // a: first -> Coaching Plans
  await insert(a._id, '2026-04-10', { payment: { status: 'Success', amount: 12999, currency: 'INR' } }); // a: second -> Renewals
  await insert(a._id, '2026-08-10', { payment: { status: 'Success', amount: 12999, currency: 'INR' } }); // a: third -> Renewals
  await insert(b._id, '2026-02-10', { ambassadorCouponId: new mongoose.Types.ObjectId(), payment: { status: 'Success', amount: 4499, currency: 'INR' } }); // BA
  await insert(c._id, '2026-03-10', { payment: { status: 'Failed', amount: 9999, currency: 'INR' } }); // excluded
  await insert(c._id, '2026-03-11', { payment: { status: 'Pending', amount: 9999, currency: 'INR' } }); // excluded
  await insert(c._id, '2026-03-12', { isDeleted: true }); // excluded

  const res = await server.request('GET', '/api/admin/finance/revenue/business-types', { token: adminToken });
  assert.equal(res.status, 200);
  const d = res.body.data;
  const by = Object.fromEntries(d.categories.map((x) => [x.key, x]));
  assert.deepEqual(d.categories.map((x) => x.label), ['Brand Ambassadors', 'Coaching Plans', 'Renewals']);
  assert.equal(by.coachingPlans.revenue, 4999);
  assert.equal(by.renewals.revenue, 25998);
  assert.equal(by.renewals.payments, 2);
  assert.equal(by.brandAmbassadors.revenue, 4499);
  assert.equal(d.totalRevenue, 4999 + 25998 + 4499);
  assert.equal(d.successfulPayments, 4);

  const dash = await server.request('GET', '/api/admin/dashboard/analytics', { token: adminToken });
  assert.equal(d.totalRevenue, dash.body.data.kpis.overallRevenue, 'one recognition rule for finance and dashboard');
});

test('packages: real plans, ranked by revenue, matching the business-type total', async () => {
  const [a, b] = [await seedUser(), await seedUser()];
  const plan = (name, weeks) => GogetfitPlan.collection.insertOne({ name, planType: 'Enrollment', durationWeeks: weeks, status: 'active' }).then((r) => r.insertedId);
  const p12 = await plan('12 WEEKS GOGETFIT SOLO PLAN', 12);
  const p24 = await plan('24 WEEKS GOGETFIT SOLO PLAN', 24);
  await insert(a._id, '2026-01-10', { planId: p12, payment: { status: 'Success', amount: 4999, currency: 'INR' } });
  await insert(b._id, '2026-02-10', { planId: p12, payment: { status: 'Success', amount: 4999, currency: 'INR' } });
  await insert(a._id, '2026-05-10', { planId: p24, payment: { status: 'Success', amount: 12999, currency: 'INR' } });
  await insert(b._id, '2026-06-10', { planId: p24, payment: { status: 'Failed', amount: 12999, currency: 'INR' } });
  await insert(b._id, '2026-07-10', { planId: p24, isDeleted: true });

  const res = await server.request('GET', '/api/admin/finance/revenue/packages', { token: adminToken });
  assert.equal(res.status, 200);
  const d = res.body.data;
  assert.deepEqual(d.packages.map((p) => [p.rank, p.packageName, p.purchases, p.revenue]), [
    [1, '24 WEEKS GOGETFIT SOLO PLAN', 1, 12999],
    [2, '12 WEEKS GOGETFIT SOLO PLAN', 2, 9998],
  ]);
  const types = (await server.request('GET', '/api/admin/finance/revenue/business-types', { token: adminToken })).body.data;
  assert.equal(d.totalRevenue, types.totalRevenue);
  assert.equal(d.successfulPayments, types.successfulPayments);
  assert.equal((await server.request('GET', '/api/admin/finance/revenue/packages', { token: tokenFor(await seedUser()) })).status, 403);
});

test('coaches: attribution from the enrollment, matching the finance total', async () => {
  const [a, b, coachUser] = [await seedUser(), await seedUser(), await seedUser(['user', 'coach'])];
  const coachId = (await Coach.collection.insertOne({ userId: coachUser._id, status: 'active', profile: {} })).insertedId;
  await insert(a._id, '2026-01-10', { coachId, payment: { status: 'Success', amount: 4999, currency: 'INR' } });
  await insert(b._id, '2026-02-10', { coachId, payment: { status: 'Success', amount: 12999, currency: 'INR' } });
  await insert(b._id, '2026-03-10', { coachId: null, payment: { status: 'Success', amount: 4999, currency: 'INR' } });
  await insert(a._id, '2026-04-10', { coachId, payment: { status: 'Pending', amount: 4999, currency: 'INR' } });

  const res = await server.request('GET', '/api/admin/finance/revenue/coaches', { token: adminToken });
  assert.equal(res.status, 200);
  const d = res.body.data;
  assert.deepEqual(d.byRevenue.map((c) => [c.coachName, c.enrollments, c.clients, c.revenue]), [[coachUser.profile.name, 2, 2, 17998]]);
  assert.equal(d.unassigned.revenue, 4999);
  const types = (await server.request('GET', '/api/admin/finance/revenue/business-types', { token: adminToken })).body.data;
  assert.equal(d.totalRevenue, types.totalRevenue);
  assert.equal(types.newVsRenewal.newEnrollments.revenue + types.newVsRenewal.renewals.revenue, types.totalRevenue);
});
