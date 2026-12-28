import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import Coach from '../../src/models/coach.model.js';
import DailyUpdate from '../../src/models/daily-update.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import User from '../../src/models/user.model.js';
import WeeklyUpdate from '../../src/models/weekly-update.model.js';
import { businessDayOf } from '../../src/utils/business-date.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * Graph Stats: GET /api/users/me/graph-stats/daily and /weekly return the
 * member's COMPLETE history (no 5/6 cap), oldest first, exactly the values
 * persisted with each record, and nobody else's.
 */

let server;
let member;
let other;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const get = (path, user = member) => server.request('GET', path, { token: tokenFor(user) });
const seedUser = (name, phone, roles = ['user', 'client']) =>
  User.create({ phone: { raw: phone, normalized: phone }, profile: { name }, roles, status: 'active' });
const seedCoach = async (name, phone) => {
  const user = await seedUser(name, phone, ['user', 'coach']);
  return { user, coach: await Coach.create({ userId: user._id, profile: { level: 'LEVEL 1' }, status: 'active' }) };
};
const enroll = (user, coach, extra = {}) =>
  EnrolledClient.create({
    userId: user._id, planId: new mongoose.Types.ObjectId(), coachId: coach._id,
    enrollDate: new Date('2026-09-01'), hasStarted: true, isDeleted: false, ...extra,
  });

/** The business day [n] days before today. */
const daysAgo = (n) => businessDayOf(new Date(Date.now() - n * 86_400_000));

const daily = (clientId, date, extra = {}) => ({
  clientId,
  date,
  timezone: 'Asia/Kolkata',
  activity: { weightKg: 80, workoutMinutes: 30, steps: 6000 },
  calorieIn: { consumed: { calories: 1800.4, protein: 110.26, carbs: 200, fat: 60.04 }, targets: null },
  calorieOut: { bmr: 1700, tef: 180, eat: 240, neat: 240, total: 2360 },
  energyBalance: { kcal: -560, status: 'negative' },
  submittedAt: new Date(),
  ...extra,
});

const weekly = (clientId, reportDate, extra = {}) => ({
  clientId,
  enrollmentId: new mongoose.Types.ObjectId(),
  reportDate,
  timezone: 'Asia/Kolkata',
  status: 'submitted',
  weekNumber: 1,
  profileSnapshot: { gender: 'male', age: 30, heightCm: 175 },
  measurements: {
    weightKg: 80, neckCm: 38, chestCm: 100, rightArmFlexedCm: 35, leftArmFlexedCm: 34.5,
    waistCm: 88, hipsCm: 98, rightThighCm: 58, leftThighCm: 57.5,
  },
  progressMedia: { frontPhoto: { url: 'http://x/f.jpg', storageKey: 'f.jpg', uploadedAt: new Date() } },
  submittedAt: new Date(),
  ...extra,
});

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  member = await seedUser('Member', '919000000101');
  other = await seedUser('Other', '919000000102');
});

after(async () => {
  await server.close();
  await disconnectTestDb();
});

test('both endpoints require a login', async () => {
  for (const path of ['/api/users/me/graph-stats/daily', '/api/users/me/graph-stats/weekly']) {
    const res = await server.request('GET', path);
    assert.equal(res.status, 401, path);
  }
});

test('daily: every saved day (100, not the latest 5), oldest first, persisted values, nobody else', async () => {
  await DailyUpdate.insertMany([
    ...Array.from({ length: 100 }, (_, i) => daily(member._id, daysAgo(i))),
    daily(other._id, daysAgo(0), { activity: { weightKg: 120, workoutMinutes: 0, steps: 0 } }),
  ]);

  const res = await get('/api/users/me/graph-stats/daily');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { points, meta, today } = res.body.data;
  assert.equal(today, daysAgo(0));
  assert.deepEqual(meta, { count: 100, limit: 365, hasMore: false });
  assert.equal(points.length, 100);
  assert.equal(points[0].date, daysAgo(99));
  assert.equal(points[99].date, daysAgo(0));
  assert.deepEqual([...points].map((p) => p.date), [...points].map((p) => p.date).sort());
  assert.equal(new Set(points.map((p) => p.date)).size, 100);
  assert.ok(points.every((p) => p.weightKg === 80), 'another member leaked in');
  assert.deepEqual(points[0], {
    date: daysAgo(99),
    weightKg: 80,
    workoutMinutes: 30,
    steps: 6000,
    calorieIn: 1800,
    protein: 110.3,
    carbs: 200,
    fats: 60,
    calorieOut: 2360,
    bmr: 1700,
    tef: 180,
    eat: 240,
    neat: 240,
    energyBalance: -560,
  });
});

test('daily: missing values stay null (no food log, incomplete Calorie Out) - never 0', async () => {
  await DailyUpdate.create(
    daily(member._id, daysAgo(1), {
      calorieIn: null,
      calorieOut: { bmr: 1700, tef: null, eat: 240, neat: 240, total: null },
      energyBalance: { kcal: null, status: null },
    }),
  );
  const [p] = (await get('/api/users/me/graph-stats/daily')).body.data.points;
  for (const key of ['calorieIn', 'protein', 'carbs', 'fats', 'calorieOut', 'tef', 'energyBalance']) {
    assert.equal(p[key], null, key);
  }
  assert.equal(p.bmr, 1700);
});

test('daily: nothing saved -> empty points', async () => {
  const res = await get('/api/users/me/graph-stats/daily');
  assert.deepEqual(res.body.data.points, []);
  assert.deepEqual(res.body.data.meta, { count: 0, limit: 365, hasMore: false });
});

test('weekly: every submitted update (30, not the latest 6), oldest first, snapshot + all 9 measurements incl. hips', async () => {
  const sameDayFirst = new mongoose.Types.ObjectId();
  const sameDaySecond = new mongoose.Types.ObjectId();
  await WeeklyUpdate.insertMany([
    ...Array.from({ length: 28 }, (_, i) => weekly(member._id, daysAgo(7 * (i + 1)))),
    // Two on one day (allowed while testing): both, in creation order.
    weekly(member._id, daysAgo(0), { _id: sameDayFirst }),
    weekly(member._id, daysAgo(0), { _id: sameDaySecond, profileSnapshot: { gender: 'female', age: 31, heightCm: 176 } }),
    weekly(member._id, daysAgo(0), { status: 'draft', submittedAt: null }), // a draft is not history
    weekly(other._id, daysAgo(0), { measurements: { weightKg: 120 } }),
  ]);

  const res = await get('/api/users/me/graph-stats/weekly');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { points, meta } = res.body.data;
  assert.deepEqual(meta, { count: 30, limit: 104, hasMore: false });
  assert.equal(points[0].date, daysAgo(196));
  assert.deepEqual(points.slice(-2).map((p) => p.weeklyUpdateId), [String(sameDayFirst), String(sameDaySecond)]);
  assert.equal(new Set(points.map((p) => p.weeklyUpdateId)).size, 30);
  assert.ok(points.every((p) => p.measurements.weightKg === 80), 'another member leaked in');

  const last = points[29];
  assert.equal(last.gender, 'female');
  assert.equal(last.age, 31);
  assert.equal(last.heightCm, 176);
  assert.equal(last.weekNumber, 1);
  assert.equal(last.measurements.hipsCm, 98);
  assert.deepEqual(Object.keys(last.measurements).sort(), [
    'chestCm', 'hipsCm', 'leftArmFlexedCm', 'leftThighCm', 'neckCm', 'rightArmFlexedCm', 'rightThighCm', 'waistCm', 'weightKg',
  ]);
  // Only chart fields: no media, owner or enrollment internals.
  assert.deepEqual(Object.keys(last).sort(), [
    'age', 'date', 'gender', 'heightCm', 'measurements', 'submittedAt', 'weekNumber', 'weeklyUpdateId',
  ]);
});

test('weekly: a missing snapshot or measurement stays null', async () => {
  await WeeklyUpdate.create(
    weekly(member._id, daysAgo(2), { profileSnapshot: { gender: null, age: null, heightCm: null }, measurements: { weightKg: 79 } }),
  );
  const [p] = (await get('/api/users/me/graph-stats/weekly')).body.data.points;
  assert.equal(p.gender, null);
  assert.equal(p.heightCm, null);
  assert.equal(p.measurements.weightKg, 79);
  assert.equal(p.measurements.hipsCm, null);
});

test('queries are served by the client indexes', async () => {
  const today = daysAgo(0);
  const plan = (explain) => JSON.stringify(explain.queryPlanner.winningPlan);
  await DailyUpdate.init();
  await WeeklyUpdate.init();
  const d = await DailyUpdate.find({ clientId: member._id, date: { $lte: today } }).sort({ date: 1 }).explain('queryPlanner');
  assert.match(plan(d), /dailyupdate_client_day/);
  const w = await WeeklyUpdate.find({ clientId: member._id, status: 'submitted', reportDate: { $lte: today } })
    .sort({ reportDate: 1, _id: 1 })
    .explain('queryPlanner');
  assert.match(plan(w), /weekly_update_client_history/);
});

// --- Coach: GET /api/coach/clients/:userId/graph-stats/{daily,weekly} ---

const coachPath = (client, tab) => `/api/coach/clients/${client._id ?? client}/graph-stats/${tab}`;

test('coach: an own client\'s Daily history is exactly what the member sees (full, oldest first, nulls kept)', async () => {
  const { user: coachUser, coach } = await seedCoach('Coach A', '919000000201');
  await enroll(member, coach);
  await DailyUpdate.insertMany([
    ...Array.from({ length: 60 }, (_, i) => daily(member._id, daysAgo(i + 1))),
    daily(member._id, daysAgo(0), { calorieIn: null, energyBalance: { kcal: null, status: null } }),
    daily(other._id, daysAgo(0), { activity: { weightKg: 120, workoutMinutes: 0, steps: 0 } }),
  ]);

  const res = await get(coachPath(member, 'daily'), coachUser);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, (await get('/api/users/me/graph-stats/daily')).body);
  const { points, meta } = res.body.data;
  assert.deepEqual(meta, { count: 61, limit: 365, hasMore: false });
  assert.equal(points[0].date, daysAgo(60));
  assert.equal(points[60].date, daysAgo(0));
  assert.equal(points[0].energyBalance, -560);
  assert.equal(points[60].calorieIn, null);
  assert.equal(points[60].energyBalance, null);
  assert.ok(points.every((p) => p.weightKg === 80), 'another member leaked in');
});

test('coach: an own client\'s Weekly history - every update from this coach\'s cycles, same shape as /me', async () => {
  const a = await seedCoach('Coach A', '919000000201');
  const b = await seedCoach('Coach B', '919000000202');
  const mine = await enroll(member, a.coach);
  const old = await enroll(member, a.coach, { enrollDate: new Date('2026-01-01') });
  const theirs = await enroll(member, b.coach);
  await WeeklyUpdate.insertMany([
    ...Array.from({ length: 20 }, (_, i) => weekly(member._id, daysAgo(7 * (i + 1)), { enrollmentId: mine._id })),
    ...Array.from({ length: 10 }, (_, i) => weekly(member._id, daysAgo(7 * (i + 21)), { enrollmentId: old._id })),
    weekly(member._id, daysAgo(1), { enrollmentId: mine._id, measurements: { weightKg: 79 } }),
    weekly(member._id, daysAgo(2), { enrollmentId: theirs._id }),
    weekly(member._id, daysAgo(3), { enrollmentId: theirs._id }),
  ]);

  const res = await get(coachPath(member, 'weekly'), a.user);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { points, meta } = res.body.data;
  assert.deepEqual(meta, { count: 31, limit: 104, hasMore: false });
  assert.equal(points[0].date, daysAgo(210));
  assert.equal(points[30].date, daysAgo(1));
  assert.equal(points[30].measurements.hipsCm, null);
  assert.equal(points[30].measurements.weightKg, 79);

  // Point for point what the member's own endpoint returns, minus coach B's cycle.
  const own = (await get('/api/users/me/graph-stats/weekly')).body.data.points;
  assert.equal(own.length, 33);
  const coachBIds = new Set(
    (await WeeklyUpdate.find({ enrollmentId: theirs._id }, { _id: 1 }).lean()).map((d) => String(d._id)),
  );
  assert.deepEqual(points, own.filter((p) => !coachBIds.has(p.weeklyUpdateId)));

  // Coach B sees only their own cycle.
  const resB = await get(coachPath(member, 'weekly'), b.user);
  assert.deepEqual(resB.body.data.points.map((p) => p.weeklyUpdateId).sort(), [...coachBIds].sort());
});

test('coach: a member who is not their client (or whose enrollment was deleted) is a 404, never data', async () => {
  const a = await seedCoach('Coach A', '919000000201');
  const b = await seedCoach('Coach B', '919000000202');
  await enroll(member, b.coach); // coach B's client, not A's
  await enroll(other, a.coach, { isDeleted: true });
  await DailyUpdate.create(daily(member._id, daysAgo(0)));
  await DailyUpdate.create(daily(other._id, daysAgo(0)));
  await WeeklyUpdate.create(weekly(member._id, daysAgo(0)));

  for (const tab of ['daily', 'weekly']) {
    for (const target of [member, other, new mongoose.Types.ObjectId(), 'not-an-id']) {
      const res = await get(coachPath(target, tab), a.user);
      assert.equal(res.status, 404, `${tab} ${target._id ?? target}`);
      assert.equal(res.body.error.code, 'ENROLLED_CLIENT_NOT_FOUND');
      assert.equal(res.body.data, undefined);
    }
  }
});

test('coach routes: no token is 401; a member (no coach role) is 403, even for themself', async () => {
  const { coach } = await seedCoach('Coach A', '919000000201');
  await enroll(member, coach);
  for (const tab of ['daily', 'weekly']) {
    assert.equal((await server.request('GET', coachPath(member, tab))).status, 401, tab);
    assert.equal((await get(coachPath(member, tab), member)).status, 403, tab);
    assert.equal((await get(coachPath(member, tab), other)).status, 403, tab);
  }
});

test('graph stats are bounded: the newest 365 daily / 104 weekly points, oldest first, hasMore when older exist', async () => {
  await DailyUpdate.insertMany(Array.from({ length: 400 }, (_, i) => daily(member._id, daysAgo(i))));
  await WeeklyUpdate.insertMany(Array.from({ length: 110 }, (_, i) => weekly(member._id, daysAgo(7 * i))));

  const started = performance.now();
  const d = (await get('/api/users/me/graph-stats/daily')).body.data;
  const w = (await get('/api/users/me/graph-stats/weekly')).body.data;
  console.log(`graph-stats capped reads (400 daily + 110 weekly seeded): ${(performance.now() - started).toFixed(1)} ms`);

  assert.deepEqual(d.meta, { count: 365, limit: 365, hasMore: true });
  assert.equal(d.points[0].date, daysAgo(364));
  assert.equal(d.points[364].date, daysAgo(0));
  assert.deepEqual(d.points.map((p) => p.date), d.points.map((p) => p.date).sort());

  assert.deepEqual(w.meta, { count: 104, limit: 104, hasMore: true });
  assert.equal(w.points[0].date, daysAgo(7 * 103));
  assert.equal(w.points[103].date, daysAgo(0));

  // Exactly at the cap: everything fits, nothing older - hasMore stays false.
  await DailyUpdate.deleteMany({ clientId: member._id, date: { $lt: daysAgo(364) } });
  assert.deepEqual((await get('/api/users/me/graph-stats/daily')).body.data.meta, { count: 365, limit: 365, hasMore: false });
});
