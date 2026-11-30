import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import Coach from '../../src/models/coach.model.js';
import DailyUpdate from '../../src/models/daily-update.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import User from '../../src/models/user.model.js';
import WeeklyUpdate from '../../src/models/weekly-update.model.js';
import { getNeedsAttentionForCoachUser } from '../../src/services/coach-dashboard.service.js';
import { addCalendarDays, businessDayOf, startOfBusinessDay } from '../../src/utils/business-date.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * GET /api/coach/needs-attention - the signed-in coach's clients overdue on
 * their Daily Update (nothing today or the two days before) or Weekly Update
 * (nothing today or the thirteen days before), from the real submissions, in
 * IST calendar days, counted from the later of the last submission and the
 * plan's Start.
 */

// 12:00 IST on 15 Jun 2026.
const NOW = new Date('2026-06-15T06:30:00.000Z');
const TODAY = '2026-06-15';
const ago = (n, from = TODAY) => addCalendarDays(from, -n);

let server;
let coachAUser;
let coachBUser;
let coachA;
let coachB;
let plan;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });

let seq = 0;
const seedUser = (roles, name) => {
  seq += 1;
  const phone = `9184000${String(seq).padStart(5, '0')}`;
  return User.create({
    phone: { raw: phone, normalized: phone },
    profile: { name: name ?? `Member ${seq}` },
    roles,
    status: 'active',
  });
};

const seedCoach = async () => {
  const user = await seedUser(['user', 'coach']);
  const coach = await Coach.create({ userId: user._id, profile: { level: 'LEVEL 1' } });
  return { user, coach };
};

/**
 * A member with [coach], started by the coach [startedDaysAgo] days before
 * TODAY (first official day the next day), 12 weeks long.
 */
const client = async (coach, { startedDaysAgo = 30, name, extra = {}, today = TODAY } = {}) => {
  const member = await seedUser(['user', 'client'], name);
  const startedDay = ago(startedDaysAgo, today);
  const startDay = addCalendarDays(startedDay, 1);
  const enrollment = await EnrolledClient.create({
    userId: member._id,
    planId: plan._id,
    coachId: coach._id,
    enrollDate: startOfBusinessDay(ago(startedDaysAgo + 2, today)),
    hasStarted: true,
    startedAt: new Date(startOfBusinessDay(startedDay).getTime() + 10 * 3600_000),
    startDate: startOfBusinessDay(startDay),
    endDate: startOfBusinessDay(addCalendarDays(startDay, 83)),
    isDeleted: false,
    payment: { transactionId: `pay_attn_${seq}`, amount: 4999, currency: 'INR', status: 'Success' },
    ...extra,
  });
  return { member, enrollment };
};

const daily = (clientId, date) =>
  DailyUpdate.create({
    clientId,
    date,
    timezone: 'Asia/Kolkata',
    activity: { weightKg: 80, workoutMinutes: 30, steps: 6000 },
    calorieIn: { consumed: { calories: 1800, protein: 110, carbs: 200, fat: 60 }, targets: null },
    submittedAt: startOfBusinessDay(date),
  });

const weekly = (clientId, enrollmentId, reportDate, status = 'submitted') =>
  WeeklyUpdate.create({
    clientId,
    enrollmentId,
    reportDate,
    timezone: 'Asia/Kolkata',
    status,
    weekNumber: 1,
    profileSnapshot: { gender: 'male', age: 30, heightCm: 175 },
    submittedAt: status === 'submitted' ? new Date(startOfBusinessDay(reportDate).getTime() + 9 * 3600_000) : null,
  });

const attention = async (coachUser = coachAUser, now = NOW) => getNeedsAttentionForCoachUser(coachUser._id, now);
const entryOf = (result, member) => result.clients.find((c) => c.client.userId === String(member._id));
const http = (token, qs = '') => server.request('GET', `/api/coach/needs-attention${qs}`, { token });

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  plan = await GogetfitPlan.create({
    name: '12 WEEKS GOGETFIT PLAN',
    planType: 'Enrollment',
    coachLevel: 'LEVEL 1',
    durationWeeks: 12,
    personsAllowed: 1,
    pricing: { basePrice: 4999, reward: 0 },
  });
  ({ user: coachAUser, coach: coachA } = await seedCoach());
  ({ user: coachBUser, coach: coachB } = await seedCoach());
});

after(async () => {
  await server.close();
  await disconnectTestDb();
});

test('1. both updates submitted recently: not listed, and the list is empty', async () => {
  const { member, enrollment } = await client(coachA);
  await daily(member._id, ago(1));
  await weekly(member._id, enrollment._id, ago(6));

  const result = await attention();
  assert.equal(result.count, 0);
  assert.deepEqual(result.clients, []);
  assert.equal(result.today, TODAY);
  assert.equal(result.timezone, 'Asia/Kolkata');
  assert.deepEqual(result.thresholds, { dailyDays: 3, weeklyDays: 14 });
});

test('2. Daily overdue only: last Daily 3 days ago is pending, 2 days ago is not', async () => {
  const late = await client(coachA, { name: 'Late Daily' });
  await daily(late.member._id, ago(3));
  await weekly(late.member._id, late.enrollment._id, ago(5));
  const onTime = await client(coachA, { name: 'On Time' });
  await daily(onTime.member._id, ago(2));
  await weekly(onTime.member._id, onTime.enrollment._id, ago(5));

  const result = await attention();
  assert.equal(result.count, 1);
  const entry = entryOf(result, late.member);
  assert.deepEqual(entry.daily, { pending: true, lastSubmittedDate: ago(3), daysSinceLastSubmission: 3, overdueDays: 3 });
  assert.equal(entry.weekly.pending, false);
  assert.equal(entry.weekly.lastSubmittedDate, ago(5));
  assert.equal(entryOf(result, onTime.member), undefined);
});

test('3. Weekly overdue only: last Weekly 14 days ago is pending, 13 days ago is not', async () => {
  const late = await client(coachA);
  await daily(late.member._id, TODAY);
  const w = await weekly(late.member._id, late.enrollment._id, ago(14));
  const onTime = await client(coachA);
  await daily(onTime.member._id, TODAY);
  await weekly(onTime.member._id, onTime.enrollment._id, ago(13));

  const result = await attention();
  assert.equal(result.count, 1);
  const entry = entryOf(result, late.member);
  assert.equal(entry.daily.pending, false);
  assert.deepEqual(entry.weekly, {
    pending: true,
    lastSubmittedDate: ago(14),
    daysSinceLastSubmission: 14,
    overdueDays: 14,
    lastSubmittedAt: w.submittedAt.toISOString(),
  });
});

test('4. both overdue: the member appears once with both pending, ahead of single-overdue members', async () => {
  const single = await client(coachA);
  await daily(single.member._id, ago(10));
  await weekly(single.member._id, single.enrollment._id, ago(2));
  const both = await client(coachA);
  await daily(both.member._id, ago(4));
  await weekly(both.member._id, both.enrollment._id, ago(20));

  const result = await attention();
  assert.equal(result.count, 2);
  assert.equal(result.clients.filter((c) => c.client.userId === String(both.member._id)).length, 1);
  assert.equal(result.clients[0].client.userId, String(both.member._id));
  assert.equal(result.clients[0].daily.pending, true);
  assert.equal(result.clients[0].weekly.pending, true);
});

test('5. never submitted either: both pending, no last date, counted from the plan Start', async () => {
  const { member } = await client(coachA, { startedDaysAgo: 20 });
  const entry = entryOf(await attention(), member);
  assert.deepEqual(entry.daily, { pending: true, lastSubmittedDate: null, daysSinceLastSubmission: null, overdueDays: 20 });
  assert.equal(entry.weekly.pending, true);
  assert.equal(entry.weekly.lastSubmittedDate, null);
  assert.equal(entry.weekly.lastSubmittedAt, null);
});

test('6. Daily submitted but never a Weekly: Weekly pending only', async () => {
  const { member } = await client(coachA, { startedDaysAgo: 20 });
  await daily(member._id, TODAY);
  const entry = entryOf(await attention(), member);
  assert.equal(entry.daily.pending, false);
  assert.equal(entry.weekly.pending, true);
});

test('7. Weekly submitted but never a Daily: Daily pending only', async () => {
  const { member, enrollment } = await client(coachA, { startedDaysAgo: 20 });
  await weekly(member._id, enrollment._id, ago(3));
  const entry = entryOf(await attention(), member);
  assert.equal(entry.daily.pending, true);
  assert.equal(entry.weekly.pending, false);
});

test('8. a new Daily Update clears only the Daily pending status', async () => {
  const { member } = await client(coachA, { startedDaysAgo: 20 });
  assert.equal(entryOf(await attention(), member).daily.pending, true);

  await daily(member._id, TODAY);
  const entry = entryOf(await attention(), member);
  assert.equal(entry.daily.pending, false);
  assert.equal(entry.daily.lastSubmittedDate, TODAY);
  assert.equal(entry.weekly.pending, true, 'the Weekly stays pending');
});

test('9. a new Weekly Update clears only the Weekly pending status; a draft does not count', async () => {
  const { member, enrollment } = await client(coachA, { startedDaysAgo: 20 });
  await weekly(member._id, enrollment._id, TODAY, 'draft');
  assert.equal(entryOf(await attention(), member).weekly.pending, true, 'a draft is not a submission');

  await weekly(member._id, enrollment._id, TODAY);
  const entry = entryOf(await attention(), member);
  assert.equal(entry.weekly.pending, false);
  assert.equal(entry.daily.pending, true, 'the Daily stays pending');
});

test('10. coach isolation: each coach sees only their own clients; a coachId in the query is ignored', async () => {
  // Real dates: the HTTP read below uses the real clock.
  const today = businessDayOf(new Date());
  const mine = await client(coachA, { startedDaysAgo: 20, today });
  const theirs = await client(coachB, { startedDaysAgo: 20, today });

  const a = await attention(coachAUser, new Date());
  const b = await attention(coachBUser, new Date());
  assert.deepEqual(a.clients.map((c) => c.client.userId), [String(mine.member._id)]);
  assert.deepEqual(b.clients.map((c) => c.client.userId), [String(theirs.member._id)]);

  const res = await http(tokenFor(coachAUser), `?coachId=${coachB._id}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.clients.map((c) => c.client.userId), [String(mine.member._id)]);
});

test('11. not started, completed, stopped, deleted and other coaches\' members are never listed', async () => {
  await client(coachA, { extra: { hasStarted: false, startedAt: null, startDate: null, endDate: null } });
  await client(coachA, {
    startedDaysAgo: 100,
    extra: { endDate: startOfBusinessDay(ago(1)) }, // last day yesterday: completed
  });
  await client(coachA, { extra: { stoppedAt: startOfBusinessDay(ago(5)) } });
  await client(coachA, { extra: { isDeleted: true } });
  // Moved: the old enrollment with coach A is deleted, the live one is coach B's.
  const moved = await client(coachB, { startedDaysAgo: 20 });
  await EnrolledClient.create({
    userId: moved.member._id,
    planId: plan._id,
    coachId: coachA._id,
    enrollDate: startOfBusinessDay(ago(60)),
    hasStarted: true,
    startedAt: startOfBusinessDay(ago(50)),
    startDate: startOfBusinessDay(ago(49)),
    endDate: startOfBusinessDay(ago(-30)),
    isDeleted: true,
    payment: { transactionId: 'pay_attn_moved', amount: 4999, currency: 'INR', status: 'Success' },
  });

  assert.equal((await attention()).count, 0);
});

test('12a. grace from the plan Start: 2 days in is not overdue, 3 days in is Daily-pending only', async () => {
  const fresh = await client(coachA, { startedDaysAgo: 2 });
  const three = await client(coachA, { startedDaysAgo: 3 });
  const result = await attention();
  assert.equal(entryOf(result, fresh.member), undefined);
  const entry = entryOf(result, three.member);
  assert.equal(entry.daily.pending, true);
  assert.equal(entry.weekly.pending, false);
});

test('12b. a started plan whose first day is tomorrow is checked from its Start', async () => {
  // Started today: not late for anything yet.
  const { member } = await client(coachA, { startedDaysAgo: 0 });
  assert.equal(entryOf(await attention(), member), undefined);
});

test('12c. IST midnight, not UTC: last Daily on 12 Jun is fine until 23:59 IST on 14 Jun, pending from 00:00 IST on 15 Jun', async () => {
  const { member, enrollment } = await client(coachA);
  await daily(member._id, '2026-06-12');
  await weekly(member._id, enrollment._id, '2026-06-12');

  const lastMinute = new Date('2026-06-14T18:29:59.000Z'); // 23:59:59 IST, 14 Jun
  const midnight = new Date('2026-06-14T18:30:00.000Z'); // 00:00 IST, 15 Jun (still 14 Jun in UTC)
  assert.equal(businessDayOf(lastMinute), '2026-06-14');
  assert.equal(businessDayOf(midnight), '2026-06-15');

  assert.equal((await attention(coachAUser, lastMinute)).count, 0);
  assert.equal(entryOf(await attention(coachAUser, midnight), member).daily.pending, true);
});

test('12d. a future-dated record is never treated as overdue', async () => {
  const { member, enrollment } = await client(coachA);
  await daily(member._id, addCalendarDays(TODAY, 3));
  await weekly(member._id, enrollment._id, addCalendarDays(TODAY, 3));
  const result = await attention();
  assert.equal(entryOf(result, member), undefined);
});

test('a submission from before this plan began does not cover it, but the plan Start grace applies', async () => {
  const { member } = await client(coachA, { startedDaysAgo: 5 });
  await daily(member._id, ago(30)); // an earlier cycle
  const entry = entryOf(await attention(), member);
  assert.equal(entry.daily.pending, true);
  assert.equal(entry.daily.overdueDays, 5, 'counted from the Start, not the old submission');
  assert.equal(entry.daily.daysSinceLastSubmission, 30);
});

test('HTTP: the row carries the Clients-row fields the app opens Client Details with', async () => {
  const today = businessDayOf(new Date()); // the HTTP read uses the real clock
  const { member, enrollment } = await client(coachA, { startedDaysAgo: 20, name: 'Rohit Sharma', today });
  await User.updateOne({ _id: member._id }, { $set: { 'profile.profilePicture': 'http://x/p.jpg' } });

  const res = await http(tokenFor(coachAUser));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const [row] = res.body.data.clients;
  assert.equal(res.body.data.count, 1);
  assert.equal(row.enrollmentId, String(enrollment._id));
  assert.equal(row.lifecycle, 'active');
  assert.equal(row.client.name, 'Rohit Sharma');
  assert.equal(row.client.profilePicture, 'http://x/p.jpg');
  assert.equal(row.plan.name, '12 WEEKS GOGETFIT PLAN');
  assert.equal(row.daily.pending, true);
  assert.equal(row.weekly.pending, true);

  // The dashboard's Attention number is the same list's size.
  const dash = await server.request('GET', '/api/coach/dashboard', { token: tokenFor(coachAUser) });
  assert.equal(dash.body.data.attention, 1);
});

test('HTTP: no token is 401, a member is 403, a coach-role user without a profile is 404', async () => {
  assert.equal((await http()).status, 401);
  assert.equal((await http(tokenFor(await seedUser(['user', 'client'])))).status, 403);
  const res = await http(tokenFor(await seedUser(['user', 'coach'])));
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, 'COACH_NOT_FOUND');
});

test('read-only: nothing is written', async () => {
  const { member } = await client(coachA, { startedDaysAgo: 20, today: businessDayOf(new Date()) });
  await daily(member._id, ago(5));
  const snapshot = async () => ({
    enrollments: await EnrolledClient.find().lean(),
    daily: await DailyUpdate.find().lean(),
    weekly: await WeeklyUpdate.countDocuments(),
  });
  const before = await snapshot();
  await http(tokenFor(coachAUser));
  assert.deepEqual(await snapshot(), before);
  assert.ok(mongoose.isValidObjectId(String(member._id)));
});
