import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';

import Coach from '../../src/models/coach.model.js';
import DietPlan from '../../src/models/diet-plan.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import User from '../../src/models/user.model.js';
import WorkoutPlan from '../../src/models/workout-plan.model.js';
import { addToCart, purchaseCartItem } from '../../src/services/cart.service.js';
import { getClientEnrollmentsForCoachUser, getClientsForCoachUser, getCoachDashboard } from '../../src/services/coach-dashboard.service.js';
import { startPlanForCoach, stopPlanForCoach } from '../../src/services/plan-lifecycle.service.js';
import { businessDayOf } from '../../src/utils/business-date.js';
import { startOfUserDay } from '../../src/utils/user-timezone.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * Queued plans (plan-queue.service.js): a plan bought while another plan of
 * the member is live is Queued - its own list and count, never Pending, never
 * startable - and becomes Pending, first in the Pending list, at the member's
 * own midnight after the live plan's last day. Derived on every read: nothing
 * is written when it moves, so it is right whoever opens the app, and when.
 *
 * Timeline (IST): A bought 26/12 10:00, started by the coach 26/12 17:00 ->
 * Day 1 27/12, last day 20/03/2027 (12 weeks). B bought 01/02/2027.
 */
let server;
let plan;
let coachUser;
let coach;
let seq = 0;

const ist = (s) => new Date(`${s}+05:30`);
const A_BOUGHT = ist('2026-12-26T10:00:00');
const CLICK = ist('2026-12-26T17:00:00');
const B_BOUGHT = ist('2027-02-01T12:00:00');
const DURING = ist('2027-02-15T12:00:00');
const LAST_DAY = '2027-03-20';

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const seedUser = (roles, name, timezone = null) => {
  seq += 1;
  const phone = `9177300${String(seq).padStart(5, '0')}`;
  return User.create({ phone: { raw: phone, normalized: phone }, profile: { name }, roles, status: 'active', timezone, timezoneSource: timezone ? 'device' : null });
};
const seedCoach = async (name) => {
  const user = await seedUser(['user', 'coach'], name);
  return { user, coach: await Coach.create({ userId: user._id, profile: { level: 'LEVEL 1' }, status: 'active' }) };
};
/** A real app purchase (cart -> purchase) at [at]. */
const buy = async (member, at, onCoach = coach) => {
  const item = await addToCart(member._id, { coachId: String(onCoach._id), planId: String(plan._id) });
  seq += 1;
  const { enrolledClientId } = await purchaseCartItem(member._id, item.id, { paymentReference: `pay_q_${seq}`, at });
  return enrolledClientId;
};
const ready = async (member, enrollmentId, onCoach = coach) => {
  await DietPlan.create({
    planId: `q:${(seq += 1)}`, clientId: member._id, enrollmentId, coachId: onCoach._id, name: 'Diet',
    fromDate: ist('2026-12-27T00:00:00'), toDate: ist('2027-12-31T00:00:00'), assignedAt: A_BOUGHT,
    targets: { calories: 1800, fat: 50, carbs: 200, protein: 120 }, meals: [],
  });
  await WorkoutPlan.create({ planId: `qw:${(seq += 1)}`, clientId: member._id, coachId: onCoach._id, enrollmentId, name: 'Workout', assignedAt: A_BOUGHT });
};
const list = (now, params = {}, as = coachUser) => getClientsForCoachUser(as._id, params, now);
const ids = (res) => res.clients.map((r) => r.enrollmentId);
const raw = (id) => EnrolledClient.findById(id).lean();

/** A member with plan A started by the coach and plan B bought during it. */
const scenario = async (timezone = 'Asia/Kolkata', name = 'Member') => {
  const member = await seedUser(['user'], name, timezone);
  const a = await buy(member, A_BOUGHT);
  await ready(member, a);
  await startPlanForCoach(coachUser._id, a, { now: CLICK });
  const b = await buy(member, B_BOUGHT);
  await ready(member, b);
  return { member, a, b };
};

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  await WorkoutPlan.deleteMany({});
  plan = await GogetfitPlan.create({ name: '12 WEEKS GOGETFIT PLAN', planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: 12, personsAllowed: 1, pricing: { basePrice: 4999, reward: 0 }, status: 'active' });
  ({ user: coachUser, coach } = await seedCoach('Coach Arjun'));
});

after(async () => {
  await WorkoutPlan.deleteMany({});
  await server.close();
  await disconnectTestDb();
});

// --- purchase and Queued -------------------------------------------------------------

test('1. a purchase with no live plan is Pending: in the Pending list and count, not Queued', async () => {
  const member = await seedUser(['user'], 'Fresh');
  const a = await buy(member, A_BOUGHT);
  const now = ist('2026-12-26T11:00:00');
  const pending = await list(now, { status: 'pending' });
  assert.deepEqual(ids(pending), [a]);
  assert.equal(pending.clients[0].lifecycle, 'not_started');
  assert.equal(pending.clients[0].status, 'not_started');
  assert.deepEqual([pending.summary.pending, pending.summary.queued], [1, 0]);
  assert.deepEqual(ids(await list(now, { status: 'queued' })), []);
});

test('2-5. a plan bought while A is live is Queued: Queued list and count, not Pending; A still stands for the member', async () => {
  const { member, a, b } = await scenario();
  const queued = await list(DURING, { status: 'queued' });
  assert.deepEqual(ids(queued), [b]);
  assert.deepEqual([queued.clients[0].lifecycle, queued.clients[0].status], ['queued', 'queued']);
  assert.equal(queued.pagination.total, 1);
  const pending = await list(DURING, { status: 'pending' });
  assert.deepEqual(ids(pending), [], 'not in Pending');
  assert.deepEqual([pending.summary.pending, pending.summary.queued, pending.summary.active], [0, 1, 1]);

  const all = await list(DURING);
  assert.equal(all.clients.length, 1, 'one row per member on All');
  assert.deepEqual([all.clients[0].enrollmentId, all.clients[0].lifecycle, all.clients[0].enrollmentCount], [a, 'active', 2]);
  assert.equal(all.clients[0].client.userId, String(member._id));

  const dashboard = await getCoachDashboard(coachUser._id, DURING);
  assert.deepEqual([dashboard.pendingClients, dashboard.queuedClients, dashboard.activeClients], [0, 1, 1]);
  // Stored as bought: no queued flag, no dates.
  const stored = await raw(b);
  assert.deepEqual([stored.hasStarted, stored.startDate, stored.endDate, 'queued' in stored], [false, null, null, false]);
});

test('6. Client Details: the history lists the queued plan as queued, A as current', async () => {
  const { member, a, b } = await scenario();
  const history = await getClientEnrollmentsForCoachUser(coachUser._id, String(member._id), DURING);
  const byId = new Map(history.enrollments.map((e) => [e.enrollmentId, e]));
  assert.deepEqual([byId.get(a).isCurrent, byId.get(a).lifecycle], [true, 'active']);
  assert.deepEqual([byId.get(b).isCurrent, byId.get(b).lifecycle, byId.get(b).status], [false, 'queued', 'queued']);
  assert.equal(byId.get(b).plan.name, '12 WEEKS GOGETFIT PLAN', 'the queued plan is viewable');
});

// --- Start restrictions ----------------------------------------------------------------

test('8, 10. Start of a queued plan is 409 PLAN_QUEUED with the title and message, and writes nothing - up to 23:59 of A\'s last day', async () => {
  const { b } = await scenario();
  const before = await raw(b);
  for (const at of [DURING, ist(`${LAST_DAY}T23:59:59.999`)]) {
    await assert.rejects(startPlanForCoach(coachUser._id, b, { now: at }), (e) =>
      e.statusCode === 409 &&
      e.code === 'PLAN_QUEUED' &&
      e.message === 'This client is currently on an active plan. The queued plan can be started once the current plan expires.' &&
      e.details.title === 'Plan is Queued' &&
      e.details.currentPlanEndDate === LAST_DAY);
  }
  assert.deepEqual(await raw(b), before, 'no dates, no status, nothing changed');
});

test('a queued plan with no diet or workout plan yet is still refused as queued, not as "not ready"', async () => {
  const member = await seedUser(['user'], 'Not Ready Yet', 'Asia/Kolkata');
  const a = await buy(member, A_BOUGHT);
  await ready(member, a);
  await startPlanForCoach(coachUser._id, a, { now: CLICK });
  const b = await buy(member, B_BOUGHT); // nothing assigned to B
  const before = await raw(b);
  await assert.rejects(startPlanForCoach(coachUser._id, b, { now: DURING }), (e) => e.statusCode === 409 && e.code === 'PLAN_QUEUED');
  assert.deepEqual(await raw(b), before);
  // Once A has expired the usual readiness rule applies.
  await assert.rejects(startPlanForCoach(coachUser._id, b, { now: ist('2027-03-21T09:00:00') }), (e) => e.code === 'PLAN_NOT_READY');
});

test('8 over HTTP: the coach app gets 409 PLAN_QUEUED with title and message', async () => {
  const member = await seedUser(['user'], 'Http');
  const a = await buy(member, new Date(Date.now() - 2 * 86_400_000));
  await ready(member, a);
  await startPlanForCoach(coachUser._id, a, { now: new Date(Date.now() - 86_400_000) });
  const b = await buy(member, new Date());
  await ready(member, b);
  const res = await server.request('POST', `/api/coach/enrollments/${b}/start`, { token: tokenFor(coachUser) });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'PLAN_QUEUED');
  assert.equal(res.body.error.message, 'This client is currently on an active plan. The queued plan can be started once the current plan expires.');
  assert.equal(res.body.error.details.title, 'Plan is Queued');
  assert.equal((await raw(b)).hasStarted, false);
  // And the list endpoint serves the status filter.
  const queued = await server.request('GET', '/api/coach/clients?status=queued', { token: tokenFor(coachUser) });
  assert.deepEqual(queued.body.data.clients.map((r) => r.enrollmentId), [b]);
  assert.equal(queued.body.data.summary.queued, 1);
  // 'active' is a filter of its own now (the All rows); an unknown one is refused.
  const bad = await server.request('GET', '/api/coach/clients?status=bogus', { token: tokenFor(coachUser) });
  assert.equal(bad.status, 400);
});

// --- expiry: Queued -> Pending on the member's own day --------------------------------

for (const [timezone, midnightUtc] of [
  ['Asia/Kolkata', '2027-03-20T18:30:00.000Z'],
  ['Europe/London', '2027-03-21T00:00:00.000Z'],
  ['America/New_York', '2027-03-21T04:00:00.000Z'],
]) {
  test(`11-15, 16-17. ${timezone}: Queued until the member's midnight after A's last day, then the first Pending plan; Start then works`, async () => {
    const { member, a, b } = await scenario(timezone);
    const midnight = startOfUserDay('2027-03-21', timezone);
    assert.equal(midnight.toISOString(), midnightUtc);
    // Another member's ordinary pending plan, bought AFTER the transition.
    const other = await seedUser(['user'], 'Other');
    const c = await buy(other, new Date(midnight.getTime() + 3600_000));

    const justBefore = new Date(midnight.getTime() - 1000);
    assert.deepEqual(ids(await list(justBefore, { status: 'queued' })), [b], 'still queued at 23:59:59 member time');
    await assert.rejects(startPlanForCoach(coachUser._id, b, { now: justBefore }), (e) => e.code === 'PLAN_QUEUED');

    const after = new Date(midnight.getTime() + 2 * 3600_000);
    assert.deepEqual(ids(await list(after, { status: 'queued' })), [], 'gone from Queued');
    const pending = await list(after, { status: 'pending' });
    assert.deepEqual(ids(pending), [b, c], 'the transitioned plan first, whatever the purchase dates');
    assert.equal(pending.clients[0].transitionedAt, midnightUtc);
    assert.equal(pending.clients[1].transitionedAt, null);
    assert.deepEqual([pending.summary.pending, pending.summary.queued], [2, 0]);
    const all = await list(after);
    const row = all.clients.find((r) => r.client.userId === String(member._id));
    assert.deepEqual([row.enrollmentId, row.lifecycle], [b, 'not_started'], 'the member now stands as Pending on B, not as A expired');

    // The coach starts B: Day 1 the next IST day, full 12 weeks; A untouched.
    const aBefore = await raw(a);
    await ready(member, b);
    const res = await startPlanForCoach(coachUser._id, b, { now: after });
    const day1 = businessDayOf(new Date(after.getTime() + 86_400_000));
    assert.equal(res.planStartDate, day1);
    assert.equal(res.durationWeeks, 12);
    assert.deepEqual(await raw(a), aBefore);
    assert.deepEqual(ids(await list(after, { status: 'pending' })), [c]);
  });
}

test('17. New York: at India midnight A is still live on the member\'s day - B stays Queued and Start is refused until NY midnight', async () => {
  const { member, a, b } = await scenario('America/New_York');
  const indiaMidnight = ist('2027-03-21T00:00:00'); // = 20/03 14:30 in New York
  assert.deepEqual(ids(await list(indiaMidnight, { status: 'queued' })), [b]);
  assert.deepEqual(ids(await list(indiaMidnight, { status: 'pending' })), []);
  const row = (await list(indiaMidnight)).clients.find((r) => r.client.userId === String(member._id));
  assert.deepEqual([row.enrollmentId, row.lifecycle], [a, 'active']);
  await assert.rejects(startPlanForCoach(coachUser._id, b, { now: indiaMidnight }), (e) => e.code === 'PLAN_QUEUED');
});

test('18. nobody opens the app on the expiry day: days later B is Pending, transitioned at the expiry midnight, still first', async () => {
  const { b } = await scenario('Europe/London');
  const later = new Date('2027-03-26T09:00:00Z');
  const other = await seedUser(['user'], 'Late buyer');
  const c = await buy(other, new Date('2027-03-25T09:00:00Z'));
  const pending = await list(later, { status: 'pending' });
  assert.deepEqual(ids(pending), [b, c]);
  assert.equal(pending.clients[0].transitionedAt, '2027-03-21T00:00:00.000Z', 'the expiry instant, not the read time');
});

test('a Stop ends A at once: B is Pending from the stop, first in Pending', async () => {
  const { member, a, b } = await scenario();
  const stopAt = ist('2027-02-20T10:00:00');
  await stopPlanForCoach(coachUser._id, a, { now: stopAt });
  const pending = await list(new Date(stopAt.getTime() + 60_000), { status: 'pending' });
  assert.deepEqual(ids(pending), [b]);
  assert.equal(pending.clients[0].transitionedAt, stopAt.toISOString());
  assert.equal((await list(new Date(stopAt.getTime() + 60_000))).clients.find((r) => r.client.userId === String(member._id)).enrollmentId, b);
});

// --- several queued plans ----------------------------------------------------------------

test('19. two plans queued behind A: both listed (newest first), both counted; after A both Pending first, newest purchase first, none hidden', async () => {
  const { member, b } = await scenario();
  const c = await buy(member, ist('2027-02-10T09:00:00'));
  const queued = await list(DURING, { status: 'queued' });
  assert.deepEqual(ids(queued), [c, b]);
  assert.deepEqual([queued.summary.queued, queued.pagination.total], [2, 2]);

  const other = await seedUser(['user'], 'Other');
  const d = await buy(other, ist('2027-03-22T09:00:00'));
  const after = ist('2027-03-23T09:00:00');
  const pending = await list(after, { status: 'pending' });
  assert.deepEqual(ids(pending), [c, b, d], 'same transition instant: newest purchase first; then the ordinary pending plan');
  assert.deepEqual([pending.summary.pending, pending.summary.queued], [3, 0]);
  // Paged one at a time: every plan once, in the same order.
  const paged = [];
  for (let page = 1; page <= 3; page += 1) paged.push(...ids(await list(after, { status: 'pending', page, pageSize: 1 })));
  assert.deepEqual(paged, [c, b, d]);
  assert.deepEqual(ids(await list(after, { status: 'pending', page: 4, pageSize: 1 })), []);
  // All: the member stands on the newest transitioned plan, with all 3 counted.
  const row = (await list(after)).clients.find((r) => r.client.userId === String(member._id));
  assert.deepEqual([row.enrollmentId, row.enrollmentCount], [c, 3]);
  // Search keeps the per-plan list.
  assert.deepEqual(ids(await list(after, { status: 'pending', search: 'Member' })), [c, b]);
});

test('a plan running with ANOTHER coach queues this coach\'s plan too (Start would be refused)', async () => {
  const { user: otherCoachUser, coach: otherCoach } = await seedCoach('Coach Jason');
  const member = await seedUser(['user'], 'Two coaches');
  const elsewhere = await buy(member, A_BOUGHT, otherCoach);
  await ready(member, elsewhere, otherCoach);
  await startPlanForCoach(otherCoachUser._id, elsewhere, { now: CLICK });
  const mine = await buy(member, B_BOUGHT);
  const queued = await list(DURING, { status: 'queued' });
  assert.deepEqual(ids(queued), [mine]);
  const row = (await list(DURING)).clients[0];
  assert.deepEqual([row.enrollmentId, row.lifecycle], [mine, 'queued'], 'this coach sees the member as Queued');
  await ready(member, mine);
  await assert.rejects(startPlanForCoach(coachUser._id, mine, { now: DURING }), (e) => e.code === 'PLAN_QUEUED');
});

test('a pending plan bought before A was started is queued while A runs, and never hidden behind A once A ends', async () => {
  const member = await seedUser(['user'], 'Early buyer');
  const older = await buy(member, ist('2026-12-20T09:00:00'));
  const a = await buy(member, A_BOUGHT);
  await ready(member, a);
  await startPlanForCoach(coachUser._id, a, { now: CLICK });
  assert.deepEqual(ids(await list(DURING, { status: 'queued' })), [older]);
  const after = ist('2027-03-25T09:00:00');
  assert.deepEqual(ids(await list(after, { status: 'pending' })), [older]);
  const row = (await list(after)).clients[0];
  assert.deepEqual([row.enrollmentId, row.lifecycle], [older, 'not_started'], 'not A as expired');
});
