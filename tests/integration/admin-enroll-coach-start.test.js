import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';

import Coach from '../../src/models/coach.model.js';
import DietPlan from '../../src/models/diet-plan.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import User from '../../src/models/user.model.js';
import WorkoutPlan from '../../src/models/workout-plan.model.js';
import { planAccessOf } from '../../src/services/plan-lifecycle.service.js';
import { addCalendarDays, businessDayOf } from '../../src/utils/business-date.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * The business flow end to end, over HTTP, on the real clock:
 *   1. Admin enrolls a client under a coach (Add Client) - no plan dates.
 *   2. The client is Pending: not started, nothing unlocked.
 *   3. The coach presses Start Plan.
 *   4. Day 1 = tomorrow (IST); last day = Day 1 + weeks x 7 - 1 (inclusive),
 *      for 2- and 12-week plans and for India, New York and London members.
 */
let server;
let admin;
let coachUser;
let coach;
let seq = 0;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const seedUser = (roles, name, extra = {}) => {
  seq += 1;
  const phone = `9177100${String(seq).padStart(5, '0')}`;
  return User.create({ phone: { raw: phone, normalized: phone }, profile: { name }, roles, status: 'active', ...extra });
};
const adminList = async (userId) =>
  (await server.request('GET', `/api/admin/enrolled-clients?userId=${userId}`, { token: tokenFor(admin) })).body.data.enrolledClients[0];

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  await WorkoutPlan.deleteMany({});
  admin = await seedUser(['user', 'admin'], 'QA Admin');
  coachUser = await seedUser(['user', 'coach'], 'QA Coach');
  coach = await Coach.create({ userId: coachUser._id, profile: { level: 'LEVEL 1' }, status: 'active' });
});

after(async () => {
  await WorkoutPlan.deleteMany({});
  await server.close();
  await disconnectTestDb();
});

const CASES = [];
for (const timezone of ['Asia/Kolkata', 'America/New_York', 'Europe/London']) {
  for (const weeks of [2, 12]) CASES.push({ timezone, weeks });
}

for (const { timezone, weeks } of CASES) {
  test(`admin enrolls (${timezone}, ${weeks}-week plan): Pending with no dates; coach Start sets Day 1 tomorrow IST and ${weeks * 7} inclusive days`, async () => {
    const plan = await GogetfitPlan.create({
      name: `${weeks} WEEKS QA PLAN`, planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: weeks, personsAllowed: 1,
      pricing: { basePrice: 1999, reward: 0 }, status: 'active',
    });
    const member = await seedUser(['user'], `QA Member ${timezone}`, { timezone, timezoneSource: 'device' });
    const today = businessDayOf(new Date());

    // 1. Admin enrolls - the body carries no plan dates.
    const created = await server.request('POST', '/api/admin/enrolled-clients', {
      token: tokenFor(admin),
      body: {
        userId: String(member._id), planId: String(plan._id), coachId: String(coach._id), couponId: null, enrollDate: today,
        payment: { method: 'cash', amount: 1999, paymentDate: today, referenceId: null, notes: null },
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.data.enrolledClient.id;

    // 2. Pending: not started, no dates, nothing unlocked.
    let doc = await EnrolledClient.findById(id).lean();
    assert.deepEqual([doc.hasStarted, doc.startDate, doc.endDate, doc.startedAt ?? null], [false, null, null, null]);
    let row = await adminList(member._id);
    assert.deepEqual([row.status, row.isCurrent, row.startDate, row.endDate], ['not_started', false, null, null]);
    let { access } = await planAccessOf(member._id, new Date());
    assert.equal(access.planActive, false, 'nothing unlocked before Start');
    assert.equal(access.canSubmitFoodLog, false);

    // 3. The coach assigns diet + workout and presses Start Plan.
    await DietPlan.create({
      planId: `qa:${id}`, clientId: member._id, enrollmentId: id, coachId: coach._id, name: 'QA Diet',
      fromDate: new Date(), toDate: new Date(Date.now() + 120 * 86_400_000), assignedAt: new Date(),
      targets: { calories: 1800, fat: 50, carbs: 200, protein: 120 }, meals: [],
    });
    await WorkoutPlan.create({ planId: `qa-w:${id}`, clientId: member._id, coachId: coach._id, enrollmentId: id, name: 'QA Workout', assignedAt: new Date() });
    const clickedDay = businessDayOf(new Date());
    const started = await server.request('POST', `/api/coach/enrollments/${id}/start`, { token: tokenFor(coachUser) });
    assert.equal(started.status, 200, JSON.stringify(started.body));

    // 4. Approved rule: Day 1 = the day after the click (IST); weeks x 7 days, last day inclusive.
    const day1 = addCalendarDays(clickedDay, 1);
    const lastDay = addCalendarDays(day1, weeks * 7 - 1);
    assert.equal(started.body.data.planStartDate, day1);
    assert.equal(started.body.data.planEndDate, lastDay);
    assert.equal(started.body.data.durationWeeks, weeks);
    doc = await EnrolledClient.findById(id).lean();
    assert.equal(doc.hasStarted, true);
    assert.equal(businessDayOf(doc.startDate), day1);
    assert.equal(businessDayOf(doc.endDate), lastDay);
    assert.equal(Math.round((doc.endDate - doc.startDate) / 86_400_000) + 1, weeks * 7, 'inclusive duration');

    // Pending -> Active, and features unlock at once (scheduled, Start pressed).
    row = await adminList(member._id);
    assert.deepEqual([row.status, row.isCurrent], ['active', true]);
    ({ access } = await planAccessOf(member._id, new Date()));
    assert.equal(access.planActive, true, 'unlocked after Start');
    assert.equal(access.canSubmitFoodLog, true);
    assert.deepEqual([access.planStartDate, access.planEndDate], [day1, lastDay]);

    // The member's timezone does not move the plan dates.
    assert.equal((await User.findById(member._id).lean()).timezone, timezone);
  });
}
