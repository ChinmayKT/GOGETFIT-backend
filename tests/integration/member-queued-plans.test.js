import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';

import Coach from '../../src/models/coach.model.js';
import DietPlan from '../../src/models/diet-plan.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import User from '../../src/models/user.model.js';
import WorkoutPlan from '../../src/models/workout-plan.model.js';
import { addToCart, purchaseCartItem } from '../../src/services/cart.service.js';
import { getClientsForCoachUser } from '../../src/services/coach-dashboard.service.js';
import { listMemberEnrollments } from '../../src/services/member-enrollment.service.js';
import { startPlanForCoach, stopPlanForCoach } from '../../src/services/plan-lifecycle.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * Queued plans as the MEMBER sees them (GET /users/me/enrollments): a plan
 * bought while another of theirs is live reads `queued`, with the last day of
 * the plan it waits for - the same rule as the coach side
 * (plan-queue.service.js), on the member's own day, never stored.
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
  const phone = `9177500${String(seq).padStart(5, '0')}`;
  return User.create({ phone: { raw: phone, normalized: phone }, profile: { name }, roles, status: 'active', timezone, timezoneSource: timezone ? 'device' : null });
};
const buy = async (member, at) => {
  const item = await addToCart(member._id, { coachId: String(coach._id), planId: String(plan._id) });
  seq += 1;
  const { enrolledClientId } = await purchaseCartItem(member._id, item.id, { paymentReference: `pay_mq_${seq}`, at });
  return String(enrolledClientId);
};
const ready = async (member, enrollmentId) => {
  await DietPlan.create({
    planId: `mq:${(seq += 1)}`, clientId: member._id, enrollmentId, coachId: coach._id, name: 'Diet',
    fromDate: ist('2026-12-27T00:00:00'), toDate: ist('2027-12-31T00:00:00'), assignedAt: A_BOUGHT,
    targets: { calories: 1800, fat: 50, carbs: 200, protein: 120 }, meals: [],
  });
  await WorkoutPlan.create({ planId: `mqw:${(seq += 1)}`, clientId: member._id, coachId: coach._id, enrollmentId, name: 'Workout', assignedAt: A_BOUGHT });
};
/** The member's own list at [now], on their own day. */
const mine = async (member, now) => {
  const res = await listMemberEnrollments(member._id, now, member.timezone ?? 'Asia/Kolkata');
  return { ...res, byId: Object.fromEntries(res.enrollments.map((e) => [e.id, e])) };
};
/** A plan A started by the coach and a plan B bought during it. */
const scenario = async (timezone = 'Asia/Kolkata') => {
  const member = await seedUser(['user'], 'Member', timezone);
  const a = await buy(member, A_BOUGHT);
  await ready(member, a);
  await startPlanForCoach(coachUser._id, a, { now: CLICK });
  const b = await buy(member, B_BOUGHT);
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
  coachUser = await seedUser(['user', 'coach'], 'Coach Arjun');
  coach = await Coach.create({ userId: coachUser._id, profile: { level: 'LEVEL 1' }, status: 'active' });
});

after(async () => {
  await WorkoutPlan.deleteMany({});
  await server.close();
  await disconnectTestDb();
});

test('a plan bought while another is active reads queued, with the current plan\'s last day; the active one stays active and current', async () => {
  const { member, a, b } = await scenario();
  const { byId, current } = await mine(member, DURING);
  assert.equal(byId[b].status, 'queued');
  assert.equal(byId[b].currentPlanEndDay, LAST_DAY);
  assert.equal(byId[b].hasStarted, false);
  assert.equal(byId[a].status, 'active');
  assert.equal(byId[a].currentPlanEndDay, null);
  assert.equal(current.id, a, 'the queued plan never takes "current" from the running one');
});

test('queued through 23:59 of the last day; from the member\'s midnight it is an ordinary not_started plan again', async () => {
  for (const [timezone, midnightUtc] of [
    ['Asia/Kolkata', '2027-03-20T18:30:00.000Z'],
    ['Europe/London', '2027-03-21T00:00:00.000Z'],
    ['America/New_York', '2027-03-21T04:00:00.000Z'],
  ]) {
    const { member, a, b } = await scenario(timezone);
    const midnight = new Date(midnightUtc);
    const before = await mine(member, new Date(midnight.getTime() - 1000));
    assert.equal(before.byId[b].status, 'queued', `${timezone}: still queued at 23:59:59`);
    assert.equal(before.byId[a].status, 'active', `${timezone}: A runs to the end of its last day`);

    const afterMidnight = await mine(member, new Date(midnight.getTime() + 1000));
    assert.equal(afterMidnight.byId[b].status, 'not_started', `${timezone}: pending once A expires`);
    assert.equal(afterMidnight.byId[b].currentPlanEndDay, null);
    assert.equal(afterMidnight.byId[a].status, 'inactive');
  }
});

test('New York: at India midnight the member\'s plan is still live, so B is still queued', async () => {
  const { member, b } = await scenario('America/New_York');
  const { byId } = await mine(member, ist('2027-03-21T00:05:00'));
  assert.equal(byId[b].status, 'queued');
});

test('a coach Stop of the running plan makes the queued plan pending at once', async () => {
  const { member, a, b } = await scenario();
  await stopPlanForCoach(coachUser._id, a, { now: DURING });
  const { byId } = await mine(member, new Date(DURING.getTime() + 60_000));
  assert.equal(byId[a].status, 'stopped');
  assert.equal(byId[b].status, 'not_started');
});

test('an ordinary purchase with no live plan stays not_started; active, ended and stopped keep their statuses', async () => {
  const solo = await seedUser(['user'], 'Solo');
  const p = await buy(solo, B_BOUGHT);
  assert.equal((await mine(solo, DURING)).byId[p].status, 'not_started');

  // Nothing bought during it: A alone reads active, then inactive after it ends.
  const only = await seedUser(['user'], 'Only A');
  const a = await buy(only, A_BOUGHT);
  await ready(only, a);
  await startPlanForCoach(coachUser._id, a, { now: CLICK });
  assert.equal((await mine(only, DURING)).byId[a].status, 'active');
  assert.equal((await mine(only, ist('2027-04-01T12:00:00'))).byId[a].status, 'inactive');
});

test('member and coach agree: what the member sees as queued is the coach\'s Queued list', async () => {
  const { member, b } = await scenario();
  const coachView = await getClientsForCoachUser(coachUser._id, { status: 'queued' }, DURING);
  assert.deepEqual(coachView.clients.map((r) => r.enrollmentId), [b]);
  assert.equal((await mine(member, DURING)).byId[b].status, 'queued');
});

test('over HTTP: GET /users/me/enrollments serves queued; an early Start is still refused and writes nothing', async () => {
  const member = await seedUser(['user'], 'Http', 'Asia/Kolkata');
  const a = await buy(member, new Date(Date.now() - 2 * 86_400_000));
  await ready(member, a);
  await startPlanForCoach(coachUser._id, a, { now: new Date(Date.now() - 86_400_000) });
  const b = await buy(member, new Date());

  const res = await server.request('GET', '/api/users/me/enrollments', { token: tokenFor(member) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const rows = Object.fromEntries(res.body.data.enrollments.map((e) => [e.id, e]));
  assert.equal(rows[b].status, 'queued');
  assert.match(rows[b].currentPlanEndDay, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(rows[b].currentPlanEndDay, rows[a].endDay);
  assert.equal(rows[a].status, 'active');
  assert.equal(res.body.data.current.id, a);

  const start = await server.request('POST', `/api/coach/enrollments/${b}/start`, { token: tokenFor(coachUser) });
  assert.equal(start.status, 409);
  assert.equal(start.body.error.code, 'PLAN_QUEUED');
  const again = await server.request('GET', '/api/users/me/enrollments', { token: tokenFor(member) });
  assert.equal(again.body.data.enrollments.find((e) => e.id === b).hasStarted, false);
});
