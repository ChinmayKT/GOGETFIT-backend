import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';

import User from '../../src/models/user.model.js';
import Coach from '../../src/models/coach.model.js';
import CartItem from '../../src/models/cart-item.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import { getCoachCapacity, memberAvailability } from '../../src/services/coach-capacity.service.js';
import { purchaseCartItem } from '../../src/services/cart.service.js';
import { assignGroupMembers } from '../../src/services/group-enrollment.service.js';
import { createManualEnrollment } from '../../src/services/enrolled-client.service.js';
import { countCoachEnrollments } from '../../src/services/coach-dashboard.service.js';
import { computeDashboardAnalytics } from '../../src/services/dashboard-analytics.service.js';
import { classifyPurchases, summarizeByPackage } from '../../src/services/finance-revenue.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * Multi-member (group) plans: a purchase holds the plan's personsAllowed in coach
 * capacity seats, with one enrollment for the purchaser.
 */

const NOV_5 = new Date('2026-11-05T06:00:00.000Z');

let server;
let plans; // personsAllowed -> plan
let phone = 917200000000;

const seedUser = (roles = ['user']) => {
  phone += 1;
  return User.create({ phone: { raw: String(phone), normalized: String(phone) }, profile: { name: `U${phone}` }, roles, status: 'active' });
};

const seedCoach = async (monthlySlots) => {
  const user = await seedUser(['user', 'coach']);
  return Coach.create({ userId: user._id, profile: { level: 'LEVEL 1', monthlySlots }, status: 'active' });
};

const seedCart = async (coach, persons) => {
  const member = await seedUser();
  const item = await CartItem.create({ userId: member._id, coachId: coach._id, planId: plans[persons]._id, status: 'active', addedAt: new Date() });
  return { member, item };
};

const buy = async (coach, persons, at = NOV_5) => {
  const { member, item } = await seedCart(coach, persons);
  return purchaseCartItem(member._id, item._id, { paymentReference: `ref_${item._id}`, at });
};

const capacityOf = (coach, at = NOV_5) => getCoachCapacity(String(coach._id), at);
const availabilityOf = async (coach, at = NOV_5) =>
  (await memberAvailability([await Coach.findById(coach._id).lean()], at)).get(String(coach._id));

const refused = (error) => error?.code === 'COACH_FULLY_BOOKED' && error?.statusCode === 409;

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
  plans = {};
  for (const persons of [1, 2, 3, 4]) {
    plans[persons] = await GogetfitPlan.create({
      name: `${persons} PERSON`, planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: 12, personsAllowed: persons,
      pricing: { basePrice: 4999, reward: null }, status: 'active',
    });
  }
});

test('a purchase holds personsAllowed seats with one enrollment: 9 -> 8, 7, 6, 5', async () => {
  for (const persons of [1, 2, 3, 4]) {
    const coach = await seedCoach(9);
    assert.equal((await availabilityOf(coach)).availableSlots, 9);

    const result = await buy(coach, persons);

    const enrollments = await EnrolledClient.find({ coachId: coach._id }).lean();
    assert.equal(enrollments.length, 1, `${persons}-person: one enrollment, for the purchaser`);
    assert.equal(String(enrollments[0]._id), result.enrolledClientId);
    assert.equal(enrollments[0].capacitySeats, persons);
    const capacity = await capacityOf(coach);
    assert.equal(capacity.confirmedBookings, persons, `${persons}-person: seats used`);
    assert.equal(capacity.remainingCapacity, 9 - persons, `${persons}-person: seats left`);
    assert.equal((await availabilityOf(coach)).availableSlots, 9 - persons, `${persons}-person: shown to members`);
  }
});

test('a plan bigger than what is left is refused and leaves nothing behind', async () => {
  // [seats left, persons, succeeds]
  const cases = [
    [3, 1, true], [3, 2, true], [3, 3, true], [3, 4, false],
    [1, 1, true], [1, 2, false], [1, 3, false], [1, 4, false],
    [0, 1, false], [0, 2, false], [0, 3, false], [0, 4, false],
  ];
  for (const [left, persons, succeeds] of cases) {
    const coach = await seedCoach(left);
    const { member, item } = await seedCart(coach, persons);
    const purchase = purchaseCartItem(member._id, item._id, { paymentReference: `ref_${item._id}`, at: NOV_5 });
    const label = `${left} left, ${persons}-person`;
    if (succeeds) {
      await purchase;
      assert.equal((await capacityOf(coach)).remainingCapacity, left - persons, label);
    } else {
      await assert.rejects(purchase, (error) => refused(error) && /Please contact GoGetFit Support/.test(error.message), label);
      assert.equal(await EnrolledClient.countDocuments({ coachId: coach._id }), 0, label);
      assert.equal((await capacityOf(coach)).remainingCapacity, left, label);
      assert.equal(await CartItem.countDocuments({ _id: item._id, status: 'active' }), 1, `${label}: cart kept`);
    }
  }
});

test('the member is told how many slots are left when some are', async () => {
  const coach = await seedCoach(3);
  await assert.rejects(buy(coach, 4), (error) =>
    refused(error) && error.message === 'This coach has only 3 slots left this month, and this 4-person plan needs 4. Please contact GoGetFit Support.');
  await buy(coach, 3);
  await assert.rejects(buy(coach, 1), (error) => refused(error) && /fully booked/.test(error.message));
});

test('concurrent group purchases never hold more seats than the month has', async () => {
  for (const [capacity, groups] of [
    [4, [4, 4]],
    [5, [4, 2]],
    [9, [4, 4, 3, 2]],
    [9, [4, 3, 2, 2, 1, 1, 4, 3]],
  ]) {
    const coach = await seedCoach(capacity);
    const carts = await Promise.all(groups.map((persons) => seedCart(coach, persons)));
    const results = await Promise.allSettled(
      carts.map(({ member, item }) => purchaseCartItem(member._id, item._id, { paymentReference: `ref_${item._id}`, at: NOV_5 })),
    );
    const label = `capacity ${capacity}, groups ${groups}`;
    assert.ok(results.every((r) => r.status === 'fulfilled' || refused(r.reason)), `${label}: only capacity refusals`);

    const won = groups.filter((_, i) => results[i].status === 'fulfilled');
    const held = won.reduce((n, persons) => n + persons, 0);
    const enrollments = await EnrolledClient.find({ coachId: coach._id }).lean();
    assert.equal(enrollments.length, won.length, label);
    assert.equal(enrollments.reduce((n, e) => n + e.capacitySeats, 0), held, label);
    assert.ok(held <= capacity, `${label}: held ${held}`);
    assert.equal((await capacityOf(coach)).confirmedBookings, held, label);
    assert.ok(won.length >= 1, `${label}: someone wins`);
  }
});

test('a repeated payment reference holds the group once, concurrently or later', async () => {
  const coach = await seedCoach(9);
  const { member, item } = await seedCart(coach, 4);
  const input = { paymentReference: 'gateway_group', at: NOV_5 };

  const results = await Promise.allSettled([
    purchaseCartItem(member._id, item._id, input),
    purchaseCartItem(member._id, item._id, input),
    purchaseCartItem(member._id, item._id, input),
  ]);
  assert.ok(results.some((r) => r.status === 'fulfilled'));
  const retry = await purchaseCartItem(member._id, item._id, input);
  assert.equal(retry.idempotent, true);

  assert.equal(await EnrolledClient.countDocuments({ coachId: coach._id }), 1);
  assert.equal((await capacityOf(coach)).confirmedBookings, 4);
});

test('a failed group purchase holds nothing, and a retry then succeeds', async () => {
  const coach = await seedCoach(9);
  const { member, item } = await seedCart(coach, 4);
  await assert.rejects(
    purchaseCartItem(member._id, item._id, { paymentReference: 'ref_x', couponCode: 'NOPE', at: NOV_5 }),
    (error) => error?.code === 'COUPON_NOT_FOUND',
  );
  assert.equal((await capacityOf(coach)).confirmedBookings, 0);

  await purchaseCartItem(member._id, item._id, { paymentReference: 'ref_x', at: NOV_5 });
  assert.equal((await capacityOf(coach)).confirmedBookings, 4);
  assert.equal(await EnrolledClient.countDocuments({ coachId: coach._id }), 1);
});

test('older enrollments without capacitySeats count as 1 seat each', async () => {
  const coach = await seedCoach(9);
  const member = await seedUser();
  // As written before this field existed: raw insert, no capacitySeats.
  await EnrolledClient.collection.insertMany([
    { userId: member._id, planId: plans[4]._id, coachId: coach._id, enrollDate: NOV_5, capacityAccountingMonth: '2026-11', isDeleted: false },
    { userId: member._id, planId: plans[1]._id, coachId: coach._id, enrollDate: NOV_5, isDeleted: false },
  ]);
  assert.equal((await capacityOf(coach)).confirmedBookings, 2);

  await buy(coach, 4);
  const capacity = await capacityOf(coach);
  assert.equal(capacity.confirmedBookings, 6);
  assert.equal(capacity.remainingCapacity, 3);
  assert.equal(capacity.history.find((h) => h.month === '2026-11').confirmedBookings, 6);
  await assert.rejects(buy(coach, 4), refused);
});

test('editing a plan later never changes the seats an earlier purchase holds', async () => {
  const coach = await seedCoach(9);
  await buy(coach, 4);
  await GogetfitPlan.updateOne({ _id: plans[4]._id }, { $set: { personsAllowed: 2 } });
  assert.equal((await capacityOf(coach)).confirmedBookings, 4);
  await buy(coach, 4); // The plan now holds 2.
  assert.equal((await capacityOf(coach)).confirmedBookings, 6);
});

test('the daily release counts seats: a 4-person plan takes 4 of the first 9', async () => {
  const coach = await seedCoach(30);
  await buy(coach, 4);
  assert.equal((await availabilityOf(coach)).availableSlots, 5);
  await buy(coach, 4);
  assert.equal((await availabilityOf(coach)).availableSlots, 1);
  // Only the month is enforced, so a 4-person plan stays buyable after the
  // first batch, when later batches release 3 at a time.
  await buy(coach, 4);
  const capacity = await capacityOf(coach);
  assert.equal(capacity.bookedToday, 12);
  assert.equal(capacity.remainingCapacity, 18);
});

test('a group plan cannot be added to the cart when the coach has fewer seats left', async () => {
  const coach = await seedCoach(3);
  const member = await seedUser();
  const token = jwt.sign({ sub: String(member._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const add = (persons) =>
    server.request('POST', '/api/users/me/cart', { token, body: { coachId: String(coach._id), planId: String(plans[persons]._id) } });

  const tooBig = await add(4);
  assert.equal(tooBig.status, 409);
  assert.equal(tooBig.body.error?.code ?? tooBig.body.code, 'COACH_FULLY_BOOKED');
  assert.equal((await add(3)).status, 201);
});

test('an admin recording a group plan holds its seats too', async () => {
  const now = new Date();
  const coach = await seedCoach(5);
  const admin = await seedUser(['user', 'admin']);
  const member = await seedUser();
  const input = (persons) => ({
    userId: member._id, planId: plans[persons]._id, coachId: coach._id, couponId: null, enrollDate: now, startDate: null, endDate: null,
    payment: { method: 'cash', amount: 4999, paidAt: now, referenceId: null, notes: null },
  });

  await createManualEnrollment(input(4), admin._id, now);
  const doc = await EnrolledClient.findOne({ coachId: coach._id }).lean();
  assert.equal(doc.capacitySeats, 4);
  assert.equal((await capacityOf(coach, now)).remainingCapacity, 1);
  await assert.rejects(createManualEnrollment(input(2), admin._id, now), (error) =>
    refused(error) && /only 1 monthly slot left/.test(error.message) && /Increase the coach's Monthly Slots/.test(error.message));
  await createManualEnrollment(input(1), admin._id, now);
  assert.equal((await capacityOf(coach, now)).remainingCapacity, 0);
});

test('a group purchase is one purchase and one payment in analytics, never multiplied by seats', async () => {
  const coach = await seedCoach(9);
  await buy(coach, 4);
  await buy(coach, 1);
  const enrollments = await EnrolledClient.find({ coachId: coach._id }).lean();

  const dashboard = computeDashboardAnalytics({ enrollments, now: NOV_5 });
  assert.equal(dashboard.kpis.overallRevenue, 4999 * 2);

  const packages = summarizeByPackage(enrollments);
  assert.equal(packages.successfulPayments, 2);
  const groupRow = packages.packages.find((r) => r.planId === String(plans[4]._id));
  assert.equal(groupRow.purchases, 1);
  assert.equal(groupRow.revenue, 4999);
  assert.equal(classifyPurchases(enrollments).length, 2);
});

test('the coach enrollment count rises by the whole group at purchase, and members added later change nothing', async () => {
  const coach = await seedCoach(9);
  const purchase = await buy(coach, 4);
  assert.equal((await countCoachEnrollments(coach._id, NOV_5)).totalEnrollments, 4);
  assert.equal((await capacityOf(coach)).remainingCapacity, 5);

  const members = await Promise.all([seedUser(), seedUser(), seedUser()]);
  await assignGroupMembers(purchase.enrolledClientId, { userIds: members.map((m) => String(m._id)), requestId: 'r1' }, null, NOV_5);

  const counts = await countCoachEnrollments(coach._id, NOV_5);
  assert.equal(counts.totalEnrollments, 4, 'no double count');
  assert.equal(counts.uniqueClients, 4, 'the actual clients now match the count');
  assert.equal(await EnrolledClient.countDocuments({ coachId: coach._id }), counts.totalEnrollments);
  assert.equal((await capacityOf(coach)).remainingCapacity, 5, 'no second slot use');
  assert.equal((await availabilityOf(coach)).availableSlots, 5);

  const enrollments = await EnrolledClient.find({ coachId: coach._id }).lean();
  assert.equal(computeDashboardAnalytics({ enrollments, now: NOV_5 }).kpis.totalEnrollments, 4);
});

test('admin and coach enrollment counts: a 4-person purchase counts 4, older rows count 1', async () => {
  const coach = await seedCoach(9);
  const member = await seedUser();
  await EnrolledClient.collection.insertOne({ userId: member._id, planId: plans[1]._id, coachId: coach._id, enrollDate: NOV_5, isDeleted: false });
  await buy(coach, 4);
  await buy(coach, 1);
  assert.equal((await countCoachEnrollments(coach._id, NOV_5)).totalEnrollments, 6);
  const enrollments = await EnrolledClient.find({ coachId: coach._id }).lean();
  assert.equal(computeDashboardAnalytics({ enrollments, now: NOV_5 }).kpis.totalEnrollments, 6);
});
