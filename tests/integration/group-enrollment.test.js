import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import CartItem from '../../src/models/cart-item.model.js';
import Coach from '../../src/models/coach.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import User from '../../src/models/user.model.js';
import { purchaseCartItem } from '../../src/services/cart.service.js';
import { getCoachCapacity } from '../../src/services/coach-capacity.service.js';
import { countCoachEnrollments } from '../../src/services/coach-dashboard.service.js';
import { countClientsCoached } from '../../src/services/coach.service.js';
import { getDashboardAnalytics } from '../../src/services/dashboard-analytics.service.js';
import { getFinanceOverviewKpis, getRevenueByBusinessType, getRevenueByCoach, getRevenueByPackage } from '../../src/services/finance-revenue.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/** Group plans: an admin adds the other members to a purchase already paid for. */

let server;
let adminToken;
let coach;
let seq = 0;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const seedUser = (name, { roles = ['user'], status = 'active' } = {}) => {
  seq += 1;
  const phone = `9198${String(10000000 + seq)}`;
  return User.create({ phone: { raw: phone, normalized: phone }, profile: { name }, roles, status });
};

/** A real app purchase of a [persons]-member plan. */
const buy = async (persons, ownerName = 'Asha Owner') => {
  const owner = await seedUser(ownerName);
  const plan = await GogetfitPlan.create({
    name: '12 WEEKS GROUP', planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: 12, personsAllowed: persons,
    pricing: { basePrice: 9999, reward: null }, status: 'active',
  });
  const item = await CartItem.create({ userId: owner._id, coachId: coach._id, planId: plan._id, status: 'active', addedAt: new Date() });
  const reference = `pay_${item._id}`;
  const { enrolledClientId } = await purchaseCartItem(owner._id, item._id, { paymentReference: reference });
  return { id: enrolledClientId, owner, plan, reference };
};
const seedMembers = (n, prefix = 'Member') => Promise.all(Array.from({ length: n }, (_, i) => seedUser(`${prefix} ${i + 1}`)));

const get = (path, token = adminToken) => server.request('GET', `/api/admin${path}`, { token });
const assign = (id, users, requestId = `req_${(seq += 1)}`, token = adminToken) =>
  server.request('POST', `/api/admin/group-purchases/${id}/members`, { token, body: { userIds: users.map((u) => String(u._id ?? u)), requestId } });
const search = async (term) => (await get(`/group-purchases?search=${encodeURIComponent(term)}`)).body.data.groupPurchases;
const candidates = async (id, term) => (await get(`/group-purchases/${id}/candidates?search=${encodeURIComponent(term)}`)).body.data;
const memberRows = (id) => EnrolledClient.find({ groupPurchaseId: id }).lean();

/** Every figure that must not move when members are added. */
const accounting = async () => {
  const capacity = await getCoachCapacity(String(coach._id));
  const dashboard = await getDashboardAnalytics();
  const finance = await getFinanceOverviewKpis();
  const strip = ({ generatedAt, ...rest }) => rest;
  return JSON.parse(JSON.stringify({
    seats: capacity.confirmedBookings, remaining: capacity.remainingCapacity, bookedToday: capacity.bookedToday, available: capacity.availableSlots,
    coachEnrollments: (await countCoachEnrollments(coach._id)).totalEnrollments,
    adminEnrollments: dashboard.kpis.totalEnrollments, enrollmentTrends: dashboard.enrollmentTrends,
    revenue: dashboard.kpis.overallRevenue, payments: dashboard.kpis.successfulPayments, revenueTrends: dashboard.revenueTrends,
    finance: strip(finance), packages: strip(await getRevenueByPackage()), businessTypes: strip(await getRevenueByBusinessType()), coaches: strip(await getRevenueByCoach()),
  }));
};

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});
after(async () => {
  await server.close();
  await clearTestDb();
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  adminToken = tokenFor(await seedUser('Admin', { roles: ['user', 'admin'] }));
  const coachUser = await seedUser('Coach Siri', { roles: ['user', 'coach'] });
  coach = await Coach.create({ userId: coachUser._id, profile: { level: 'LEVEL 1', monthlySlots: 50 }, status: 'active' });
});

test('group purchases are found by name, any phone format, payment reference and ids', async () => {
  const { id, owner, reference } = await buy(4);
  await buy(1, 'Asha Single'); // An individual plan is never a group purchase.
  const phone = owner.phone.normalized;
  const local = phone.slice(2);

  for (const term of ['asha', phone, `+91 ${local.slice(0, 5)} ${local.slice(5)}`, local, `0${local}`, local.slice(0, 8), reference, id, String(owner._id)]) {
    const found = await search(term);
    assert.deepEqual(found.map((p) => p.id), [id], `search ${term}`);
  }
  const [found] = await search('asha');
  assert.equal(found.owner.name, 'Asha Owner');
  assert.equal(found.coach.name, 'Coach Siri');
  assert.equal(found.plan.name, '12 WEEKS GROUP');
  assert.equal(found.paymentReference, reference);
  assert.equal(found.paymentStatus, 'Success');
  assert.deepEqual([found.totalMembers, found.assignedMembers, found.remaining, found.assignmentStatus], [4, 1, 3, 'not_assigned']);

  assert.deepEqual(await search('nobody'), []);
  assert.deepEqual(await search('.*'), [], 'the term is text, not a pattern');
  assert.equal((await get('/group-purchases?search=a')).status, 400);
});

test('unpaid, stopped, deleted and pre-capacitySeats purchases cannot be used', async () => {
  const cases = [
    [{ $set: { 'payment.status': 'Failed' } }, 400, 'GROUP_PURCHASE_NOT_ELIGIBLE'],
    [{ $set: { stoppedAt: new Date() } }, 400, 'GROUP_PURCHASE_NOT_ELIGIBLE'],
    [{ $set: { isDeleted: true } }, 404, 'GROUP_PURCHASE_NOT_FOUND'],
    [{ $unset: { capacitySeats: 1 } }, 404, 'GROUP_PURCHASE_NOT_FOUND'],
  ];
  const [member] = await seedMembers(1);
  for (const [change, status, code] of cases) {
    const { id } = await buy(3);
    await EnrolledClient.updateOne({ _id: id }, change);
    assert.equal((await search(id)).length, 0, code);
    const res = await assign(id, [member]);
    assert.equal(res.status, status);
    assert.equal(res.body.error.code, code);
    assert.equal((await memberRows(id)).length, 0);
  }
  for (const id of [String(new mongoose.Types.ObjectId()), 'nonsense']) {
    assert.equal((await assign(id, [member])).status, 404);
    assert.equal((await get(`/group-purchases/${id}`)).status, 404);
    assert.equal((await get(`/group-purchases/${id}/candidates?search=me`)).status, 404);
  }
});

test('member search: by phone and name, with why someone cannot join, and unregistered numbers', async () => {
  const { id, owner } = await buy(3);
  const free = await seedUser('Zoya Free');
  await seedUser('Zoya Blocked', { status: 'inactive' });
  const joined = await seedUser('Zoya Joined');
  assert.equal((await assign(id, [joined])).status, 201);

  const byName = (await candidates(id, 'zoya')).candidates;
  const reasons = Object.fromEntries(byName.map((c) => [c.name, [c.eligible, c.reason]]));
  assert.deepEqual(reasons, { 'Zoya Blocked': [false, 'inactive'], 'Zoya Free': [true, null], 'Zoya Joined': [false, 'already_assigned'] });
  assert.deepEqual(Object.keys(byName[0]).sort(), ['eligible', 'id', 'name', 'phone', 'profilePicture', 'reason', 'reasonMessage'], 'nothing private is returned');

  const local = free.phone.normalized.slice(2);
  for (const term of [local, `+91 ${local}`, `91${local}`, `0${local}`]) {
    const { candidates: found, unregisteredPhone } = await candidates(id, term);
    assert.deepEqual(found.map((c) => c.id), [String(free._id)], term);
    assert.equal(unregisteredPhone, null);
  }
  assert.equal((await candidates(id, owner.phone.normalized)).candidates[0].reason, 'plan_owner');
  assert.equal((await candidates(id, 'Coach Siri')).candidates[0].reason, 'plan_coach');

  const usersBefore = await User.countDocuments();
  assert.deepEqual(await candidates(id, '+91 90012 34567'), { candidates: [], hasMore: false, unregisteredPhone: '919001234567' });
  assert.deepEqual(await candidates(id, '90012345'), { candidates: [], hasMore: false, unregisteredPhone: null }, 'an unfinished number says nothing yet');
  assert.deepEqual(await candidates(id, 'No Such Name'), { candidates: [], hasMore: false, unregisteredPhone: null });
  assert.equal(await User.countDocuments(), usersBefore, 'searching never creates an account');
});

test('a search with more matches than are listed says so', async () => {
  const { id } = await buy(2);
  await seedMembers(10, 'Common');
  assert.deepEqual([(await candidates(id, 'common')).candidates.length, (await candidates(id, 'common')).hasMore], [10, false]);
  await seedUser('Common 11');
  assert.deepEqual([(await candidates(id, 'common')).candidates.length, (await candidates(id, 'common')).hasMore], [10, true]);

  await EnrolledClient.insertMany(Array.from({ length: 20 }, () => ({
    userId: new mongoose.Types.ObjectId(), planId: new mongoose.Types.ObjectId(), capacitySeats: 2, isDeleted: false, payment: { status: 'Success', transactionId: 'bulk_ref' },
  })));
  const purchases = async () => (await get('/group-purchases?search=bulk_ref')).body.data;
  assert.deepEqual([(await purchases()).groupPurchases.length, (await purchases()).hasMore], [20, false]);
  await EnrolledClient.updateOne({ _id: id }, { $set: { 'payment.transactionId': 'bulk_ref' } });
  assert.deepEqual([(await purchases()).groupPurchases.length, (await purchases()).hasMore], [20, true]);
});

test('2-, 3-, 4- and 6-member plans: everyone is enrolled and no figure moves', async () => {
  for (const persons of [2, 3, 4, 6]) {
    const { id, owner, plan } = await buy(persons, `Owner of ${persons}`);
    const members = await seedMembers(persons - 1);
    const before = await accounting();

    const res = await assign(id, members);
    assert.equal(res.status, 201);
    const { groupPurchase, assignedNow } = res.body.data;
    assert.equal(assignedNow, persons - 1);
    assert.deepEqual([groupPurchase.totalMembers, groupPurchase.assignedMembers, groupPurchase.remaining, groupPurchase.assignmentStatus], [persons, persons, 0, 'fully_assigned']);
    assert.deepEqual(groupPurchase.members.map((m) => [m.id, m.memberNumber]), members.map((m, i) => [String(m._id), i + 2]));

    assert.deepEqual(await accounting(), before, `${persons}-member: slots, enrollment count, revenue and purchases unchanged`);

    const purchase = await EnrolledClient.findById(id).lean();
    assert.equal(purchase.capacitySeats, persons);
    for (const row of await memberRows(id)) {
      assert.equal(row.capacitySeats, 0);
      assert.equal(row.payment, undefined);
      assert.equal(String(row.coachId), String(coach._id));
      assert.equal(String(row.planId), String(plan._id));
      assert.equal(row.capacityAccountingMonth, purchase.capacityAccountingMonth);
      assert.deepEqual([row.hasStarted, row.startDate, row.endDate], [false, null, null], 'the coach starts each member');
      assert.notEqual(String(row.userId), String(owner._id));
    }
    for (const member of members) assert.deepEqual((await User.findById(member._id).lean()).roles, ['user', 'client']);
  }
  const counts = await countCoachEnrollments(coach._id);
  assert.equal(counts.totalEnrollments, 15);
  assert.equal(counts.uniqueClients, 15, 'actual clients have caught up with the count');
  assert.equal((await countClientsCoached([coach._id])).get(String(coach._id)), 15);
});

test('a group can be filled in parts, and the size is the one that was bought', async () => {
  const { id, plan } = await buy(4);
  await GogetfitPlan.updateOne({ _id: plan._id }, { $set: { personsAllowed: 2 } });
  const [a, b, c, d] = await seedMembers(4);

  const first = (await assign(id, [a])).body.data.groupPurchase;
  assert.deepEqual([first.assignedMembers, first.remaining, first.assignmentStatus], [2, 2, 'partially_assigned']);

  const tooMany = await assign(id, [b, c, d]);
  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.body.error.code, 'GROUP_SEATS_EXCEEDED');
  assert.equal((await memberRows(id)).length, 1, 'nobody was added');

  assert.equal((await assign(id, [b, c])).body.data.groupPurchase.assignmentStatus, 'fully_assigned');
  const full = await assign(id, [d]);
  assert.equal(full.body.error.code, 'GROUP_SEATS_EXCEEDED');
  assert.match(full.body.error.message, /already assigned/);
});

test('one bad member refuses the whole request and changes nothing', async () => {
  const { id, owner } = await buy(5);
  const [good, joined] = await seedMembers(2);
  const inactive = await seedUser('Inactive', { status: 'inactive' });
  await assign(id, [joined]);
  const before = await accounting();

  const cases = [
    [owner, 409, 'GROUP_MEMBER_NOT_ELIGIBLE'],
    [joined, 409, 'GROUP_MEMBER_NOT_ELIGIBLE'],
    [inactive, 409, 'GROUP_MEMBER_NOT_ELIGIBLE'],
    [{ _id: coach.userId }, 409, 'GROUP_MEMBER_NOT_ELIGIBLE'],
    [{ _id: new mongoose.Types.ObjectId() }, 404, 'USER_NOT_FOUND'],
    [good, 400, 'VALIDATION_ERROR'], // Selected twice.
  ];
  for (const [bad, status, code] of cases) {
    const res = await assign(id, [good, bad]);
    assert.equal(res.status, status);
    assert.equal(res.body.error.code, code);
    assert.equal((await memberRows(id)).length, 1);
    assert.deepEqual((await User.findById(good._id).lean()).roles, ['user']);
  }
  assert.deepEqual(await accounting(), before);

  const send = (body) => server.request('POST', `/api/admin/group-purchases/${id}/members`, { token: adminToken, body });
  for (const body of [{}, { userIds: [], requestId: 'r' }, { userIds: ['x'], requestId: 'r' }, { userIds: [String(good._id)] }, { userIds: [String(good._id)], requestId: 'r', capacitySeats: 9 }]) {
    assert.equal((await send(body)).status, 400);
  }

  await Coach.updateOne({ _id: coach._id }, { $set: { status: 'inactive' } });
  assert.equal((await assign(id, [good])).body.error.code, 'COACH_INACTIVE');
});

test('a write that fails half way rolls every member back', async () => {
  const { id } = await buy(4);
  const [a, b] = await seedMembers(2);
  // Fails on the second member's role grant, after rows were already written.
  const original = User.updateOne;
  let calls = 0;
  User.updateOne = function updateOne(...args) {
    calls += 1;
    if (calls === 2) throw new Error('boom');
    return original.apply(this, args);
  };
  try {
    assert.equal((await assign(id, [a, b])).status, 500);
  } finally {
    User.updateOne = original;
  }
  assert.equal(calls, 2);
  assert.equal((await memberRows(id)).length, 0);
  assert.deepEqual((await User.findById(a._id).lean()).roles, ['user']);
  assert.equal((await assign(id, [a, b])).status, 201);
});

test('repeating a request adds nobody twice, at once or later', async () => {
  const { id } = await buy(4);
  const [a, b, c] = await seedMembers(3);
  const together = await Promise.all([assign(id, [a, b], 'same'), assign(id, [a, b], 'same'), assign(id, [b, a], 'same')]);
  assert.deepEqual(together.map((r) => r.status).sort(), [200, 200, 201]);

  const later = await assign(id, [a, b], 'same');
  assert.equal(later.status, 200);
  assert.equal(later.body.data.idempotentReplay, true);
  assert.equal((await memberRows(id)).length, 2);
  assert.equal((await assign(id, [c], 'same')).body.error.code, 'GROUP_REQUEST_REUSED');
});

test('admins assigning at the same time never overfill a group or add someone twice', async () => {
  const { id } = await buy(4);
  const [a, b, c, d, e] = await seedMembers(5);
  const results = await Promise.all([assign(id, [a, b]), assign(id, [c, d]), assign(id, [a, e]), assign(id, [b, c])]);
  assert.ok(results.every((r) => r.status === 201 || r.status === 409), results.map((r) => r.status).join());
  const rows = await memberRows(id);
  assert.equal(results.filter((r) => r.status === 201).length, 1, 'any two of these need 4 seats');
  assert.equal(rows.length, 2);

  await assert.rejects(EnrolledClient.create({ userId: rows[0].userId, planId: rows[0].planId, groupPurchaseId: id, capacitySeats: 0 }), (error) => error.code === 11000);
});

test('admins only', async () => {
  const { id } = await buy(2);
  const [member] = await seedMembers(1);
  const memberToken = tokenFor(member);
  for (const [token, status] of [[undefined, 401], [memberToken, 403]]) {
    assert.equal((await get('/group-purchases?search=asha', token ?? null)).status, status);
    assert.equal((await get(`/group-purchases/${id}/candidates?search=me`, token ?? null)).status, status);
    assert.equal((await assign(id, [member], 'r', token ?? null)).status, status);
  }
  assert.equal((await memberRows(id)).length, 0);
});

test('an added member sees the plan in the app, and in the admin list as covered by the purchase', async () => {
  const { id } = await buy(2);
  const [member] = await seedMembers(1);
  await assign(id, [member]);

  const mine = await server.request('GET', '/api/users/me/enrollments', { token: tokenFor(member) });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.data.enrollments.length, 1);
  assert.equal(mine.body.data.enrollments[0].status, 'not_started');
  assert.equal(mine.body.data.enrollments[0].payment.amount, null);
  assert.equal(mine.body.data.enrollments[0].coach.user.id, String(coach.userId));

  const listed = (await get(`/enrolled-clients?userId=${member._id}`)).body.data.enrolledClients;
  assert.equal(listed[0].groupPurchaseId, id);
  assert.equal(listed[0].amount, null);
});
