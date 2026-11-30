import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';

import Coach from '../../src/models/coach.model.js';
import DailyUpdate from '../../src/models/daily-update.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import User from '../../src/models/user.model.js';
import { getStreakCalendar, streaksOf } from '../../src/services/streak-calendar.service.js';
import { addCalendarDays, businessDayOf } from '../../src/utils/business-date.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * Streak Calendar (GET /api/users/me/streak-calendar): every plan with real
 * days - first day to actual last day - the days a Daily Update was saved for
 * that plan, and consecutive current / longest streaks. Read-only.
 */
let server;
let plan;
let member;
let other;
let coach;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
let seq = 0;
const seedUser = (roles, name) => {
  seq += 1;
  const phone = `9188400${String(seq).padStart(5, '0')}`;
  return User.create({ phone: { raw: phone, normalized: phone }, profile: { name }, roles, status: 'active' });
};
const istMidnight = (day) => new Date(`${day}T00:00:00.000+05:30`);
const noonOn = (day) => new Date(`${day}T06:30:00.000Z`); // 12:00 IST
/** A plan the coach started on [start], [days] long (last day inclusive). */
const enroll = (user, start, days, extra = {}) =>
  EnrolledClient.create({
    userId: user._id,
    planId: plan._id,
    coachId: coach._id,
    enrollDate: istMidnight(start),
    startDate: istMidnight(start),
    endDate: istMidnight(addCalendarDays(start, days - 1)),
    hasStarted: true,
    isDeleted: false,
    ...extra,
  });
/** Saved Daily Updates on [days] (as submitDailyUpdate leaves them). */
const updates = (user, days, enrollment = null) =>
  DailyUpdate.collection.insertMany(
    days.map((date) => ({ clientId: user._id, date, timezone: 'Asia/Kolkata', enrollmentId: enrollment?._id ?? null, submittedAt: noonOn(date) })),
  );
const calendarOn = (day, user = member) => getStreakCalendar(user._id, { now: noonOn(day) });

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  await EnrolledClient.deleteMany({});
  plan = await GogetfitPlan.create({ name: '4 WEEKS', planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: 4, personsAllowed: 1, pricing: { basePrice: 1, reward: 0 } });
  member = await seedUser(['user', 'client'], 'Chethan');
  other = await seedUser(['user', 'client'], 'Bob');
  const coachUser = await seedUser(['user', 'coach'], 'Prajwal');
  coach = await Coach.create({ userId: coachUser._id, profile: { level: 'LEVEL 1' } });
});

after(async () => {
  await server.close();
  await disconnectTestDb();
});

test('streaksOf: consecutive days; an open today never breaks the current run; ended plans end on their last day', () => {
  const plan28 = { startDate: '2026-10-01', endDate: '2026-10-28' };
  const done = ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-05', '2026-10-06'];
  // Today (7th) not yet submitted: the run up to yesterday stands.
  assert.deepEqual(streaksOf(done, { ...plan28, today: '2026-10-07' }), { currentStreak: 2, longestStreak: 3 });
  // Today submitted: counts.
  assert.deepEqual(streaksOf([...done, '2026-10-07'], { ...plan28, today: '2026-10-07' }), { currentStreak: 3, longestStreak: 3 });
  // Yesterday missed: 0.
  assert.deepEqual(streaksOf(done, { ...plan28, today: '2026-10-08' }), { currentStreak: 0, longestStreak: 3 });
  // Ended plan: the run ending on its last day, whatever today is.
  const ended = ['2026-10-26', '2026-10-27', '2026-10-28'];
  assert.deepEqual(streaksOf(ended, { ...plan28, today: '2026-12-01' }), { currentStreak: 3, longestStreak: 3 });
  // Not started yet / nothing done.
  assert.deepEqual(streaksOf([], { ...plan28, today: '2026-09-30' }), { currentStreak: 0, longestStreak: 0 });
});

test('1 + 9: a plan starting today with no updates - its real dates, 0 everywhere', async () => {
  await enroll(member, '2026-11-30', 28);
  const cal = await calendarOn('2026-11-30');
  assert.equal(cal.today, '2026-11-30');
  assert.equal(cal.plans.length, 1);
  const [p] = cal.plans;
  assert.equal(cal.currentEnrollmentId, p.enrollmentId);
  assert.deepEqual(
    { status: p.status, startDate: p.startDate, endDate: p.endDate, totalDays: p.totalDays, planName: p.planName },
    { status: 'active', startDate: '2026-11-30', endDate: '2026-12-27', totalDays: 28, planName: '4 WEEKS' },
  );
  assert.deepEqual(p.completedDates, []);
  assert.deepEqual([p.totalCompleted, p.currentStreak, p.longestStreak], [0, 0, 0]);
});

test('2 + 3: several updates and a run of missed days - completed dates and both streaks from the records', async () => {
  const e = await enroll(member, '2026-11-01', 28);
  await updates(member, ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-09', '2026-11-10'], e);
  const [p] = (await calendarOn('2026-11-11')).plans;
  assert.deepEqual(p.completedDates, ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-09', '2026-11-10']);
  assert.equal(p.totalCompleted, 6);
  assert.equal(p.longestStreak, 4);
  assert.equal(p.currentStreak, 2, 'today (11th) still open');
});

test('4 + 5: a plan spanning months up to its last day; updates outside its days never count', async () => {
  const e = await enroll(member, '2026-10-20', 28); // 20 Oct - 16 Nov
  await updates(member, ['2026-10-19', '2026-10-20', '2026-10-31', '2026-11-01', '2026-11-16', '2026-11-17'], e);
  const [p] = (await calendarOn('2026-11-16')).plans;
  assert.equal(p.endDate, '2026-11-16');
  assert.equal(p.status, 'active', 'its last day is still active');
  assert.deepEqual(p.completedDates, ['2026-10-20', '2026-10-31', '2026-11-01', '2026-11-16']);
  assert.equal(p.currentStreak, 1);
  assert.equal(p.longestStreak, 2);
  // The day after: completed; its history stays the same.
  const [after] = (await calendarOn('2026-11-17')).plans;
  assert.equal(after.status, 'completed');
  assert.deepEqual(after.completedDates, p.completedDates);
});

test('6 + 7 + 8: a second plan after a gap - each plan keeps only its own days; the gap belongs to neither', async () => {
  const first = await enroll(member, '2026-09-01', 28); // 1 - 28 Sep
  const second = await enroll(member, '2026-10-10', 28); // 10 Oct - 6 Nov (gap 29 Sep - 9 Oct)
  await updates(member, ['2026-09-27', '2026-09-28'], first);
  await updates(member, ['2026-10-01', '2026-10-05'], null); // in the gap
  await updates(member, ['2026-10-10', '2026-10-11'], second);
  const cal = await calendarOn('2026-10-12');
  assert.deepEqual(cal.plans.map((p) => p.startDate), ['2026-10-10', '2026-09-01'], 'newest first');
  const [now, old] = cal.plans;
  assert.equal(cal.currentEnrollmentId, now.enrollmentId);
  assert.deepEqual(now.completedDates, ['2026-10-10', '2026-10-11']);
  assert.equal(now.currentStreak, 2, 'not carried over from the first plan or the gap');
  // The completed plan is still there in full.
  assert.equal(old.status, 'completed');
  assert.deepEqual(old.completedDates, ['2026-09-27', '2026-09-28']);
  assert.equal(old.currentStreak, 2);
});

test("a record tagged with another plan's enrollment never counts for this one", async () => {
  const e = await enroll(member, '2026-11-01', 28);
  const elsewhere = await enroll(other, '2026-11-01', 28);
  await updates(member, ['2026-11-01'], e);
  await updates(member, ['2026-11-02'], elsewhere);
  const [p] = (await calendarOn('2026-11-03')).plans;
  assert.deepEqual(p.completedDates, ['2026-11-01']);
});

test('a plan the coach stopped ends on the stop day; unstarted and deleted plans have no calendar', async () => {
  await enroll(member, '2026-11-01', 28, { stoppedAt: noonOn('2026-11-10') });
  await EnrolledClient.create({ userId: member._id, planId: plan._id, coachId: coach._id, enrollDate: new Date(), hasStarted: false });
  await enroll(member, '2026-08-01', 28, { isDeleted: true });
  const cal = await calendarOn('2026-11-20');
  assert.equal(cal.plans.length, 1);
  const [p] = cal.plans;
  assert.deepEqual([p.status, p.endDate, p.scheduledEndDate, p.totalDays], ['stopped', '2026-11-10', '2026-11-28', 10]);
});

test('no plan: an empty calendar, nothing made up', async () => {
  await updates(member, ['2026-11-01']);
  const cal = await calendarOn('2026-11-02');
  assert.deepEqual([cal.plans, cal.currentEnrollmentId], [[], null]);
});

test("GET /api/users/me/streak-calendar: the token's member only, sign-in required", async () => {
  const today = businessDayOf(new Date());
  const e = await enroll(member, today, 28);
  await updates(member, [today], e);
  await enroll(other, today, 28);

  const res = await server.request('GET', '/api/users/me/streak-calendar', { token: tokenFor(member) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.today, today);
  assert.deepEqual(res.body.data.plans[0].completedDates, [today]);
  assert.equal(res.body.data.plans[0].currentStreak, 1);

  const theirs = await server.request('GET', '/api/users/me/streak-calendar', { token: tokenFor(other) });
  assert.deepEqual(theirs.body.data.plans[0].completedDates, []);

  const anon = await server.request('GET', '/api/users/me/streak-calendar');
  assert.equal(anon.status, 401);
});
