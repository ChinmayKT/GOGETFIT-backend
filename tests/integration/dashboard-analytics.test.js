import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import AuthSession from '../../src/models/auth-session.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import User from '../../src/models/user.model.js';
import { addCalendarDays, businessDayOf, startOfBusinessDay } from '../../src/utils/business-date.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * GET /api/admin/dashboard/analytics against gogetfit_test: admin only, and
 * every KPI from real rows - every user account, multi-plan clients, deleted
 * enrollments and unsuccessful payments do not inflate anything.
 */
let server;
let adminToken;
let admin;
const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
let seq = 0;
const seedUser = (roles = ['user', 'client']) => {
  seq += 1;
  const phone = `91810000${String(seq).padStart(4, '0')}`;
  return User.create({ phone: { raw: phone, normalized: phone }, profile: { name: `U${seq}` }, roles, status: 'active' });
};
const today = () => businessDayOf(new Date());
const day = (offset) => startOfBusinessDay(addCalendarDays(today(), offset));
const insertEnrollment = (userId, over = {}) =>
  EnrolledClient.collection.insertOne({
    userId, planId: new mongoose.Types.ObjectId(), enrollDate: day(-10), createdAt: day(-10), isDeleted: false,
    hasStarted: false, startDate: null, endDate: null,
    payment: { status: 'Success', amount: 4999, currency: 'INR', paidAt: day(-10) },
    ...over,
  });
const get = (token = adminToken, qs = '') => server.request('GET', `/api/admin/dashboard/analytics${qs}`, { token });

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});
beforeEach(async () => {
  await clearTestDb();
  await AuthSession.deleteMany({});
  admin = await seedUser(['user', 'admin']);
  adminToken = tokenFor(admin);
});
after(async () => {
  await server?.close();
  await disconnectTestDb();
});

test('admin only', async () => {
  const member = await seedUser();
  assert.equal((await get(tokenFor(member))).status, 403);
  assert.equal((await server.request('GET', '/api/admin/dashboard/analytics')).status, 401);
});

test('KPIs from real rows: unique app users, clients vs enrollments, lifecycle, successful revenue', async () => {
  const [a, b, c] = [await seedUser(), await seedUser(), await seedUser()];
  await seedUser(); // signed up with their number, never bought a plan - still a user
  // Repeated logins never add users: a user is an account, not a session.
  await AuthSession.create([{ userId: a._id, kind: 'app' }, { userId: a._id, kind: 'app' }, { userId: b._id, kind: 'app' }]);
  // a: 3 plans - active, expired, future-starting.
  await insertEnrollment(a._id, { hasStarted: true, startDate: day(-5), endDate: day(30), payment: { status: 'Success', amount: 12999, currency: 'INR', paidAt: day(-6) } });
  await insertEnrollment(a._id, { hasStarted: true, startDate: day(-100), endDate: day(-1) });
  await insertEnrollment(a._id, { hasStarted: true, startDate: day(1), endDate: day(84) });
  // b: one active plan with a failed payment, one pending payment, never started.
  await insertEnrollment(b._id, { hasStarted: true, startDate: day(-3), endDate: day(60), payment: { status: 'Failed', amount: 9999, currency: 'INR', paidAt: day(-3) } });
  await insertEnrollment(b._id, { payment: { status: 'Pending', amount: 9999, currency: 'INR', paidAt: day(-2) } });
  // c: a deleted enrollment counts nowhere.
  await insertEnrollment(c._id, { isDeleted: true, hasStarted: true, startDate: day(-5), endDate: day(30) });

  const res = await get();
  assert.equal(res.status, 200);
  const { kpis, planStatus, enrollmentTrends, revenueTrends, userGrowth } = res.body.data;
  assert.equal(kpis.totalAppUsers, 5, 'every account (admin, a, b, c, and the one with no plan), as the users list counts');
  assert.equal(kpis.totalClients, 2);
  assert.equal(kpis.totalEnrollments, 5);
  assert.equal(kpis.activePlans, 2, "a's active plan and b's active plan; expired and future plans excluded");
  assert.equal(kpis.overallRevenue, 12999 + 4999 + 4999, 'Failed and Pending excluded; deleted excluded');
  assert.deepEqual(planStatus, { active: 2, pending: 2, completed: 1, stopped: 0 });
  assert.equal(enrollmentTrends.length, 12);
  assert.equal(enrollmentTrends.reduce((n, m) => n + m.enrollments, 0), 5);
  assert.equal(revenueTrends.reduce((n, m) => n + m.revenue, 0), kpis.overallRevenue);
  assert.equal(userGrowth.at(-1).totalUsers, 5);
  assert.equal(userGrowth.at(-1).totalClients, kpis.totalClients);
});

test('?months= sets the chart window and is validated', async () => {
  assert.equal((await get(adminToken, '?months=6')).body.data.enrollmentTrends.length, 6);
  assert.equal((await get(adminToken, '?months=0')).status, 400);
  assert.equal((await get(adminToken, '?months=abc')).status, 400);
});
