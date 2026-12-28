import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import jwt from 'jsonwebtoken';

import env from '../../src/config/env.js';
import Coach from '../../src/models/coach.model.js';
import DailyUpdate from '../../src/models/daily-update.model.js';
import DietPlan from '../../src/models/diet-plan.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import Food from '../../src/models/food.model.js';
import FoodLog from '../../src/models/food-log.model.js';
import GoGetFitCoins from '../../src/models/gogetfit-coins.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import User from '../../src/models/user.model.js';
import WeeklyUpdate from '../../src/models/weekly-update.model.js';
import WorkoutPlan from '../../src/models/workout-plan.model.js';
import { getClientEnrollmentsForCoachUser } from '../../src/services/coach-dashboard.service.js';
import { getDailyUpdateForDay, submitDailyUpdate } from '../../src/services/daily-update.service.js';
import { getFoodLogForDay, submitFoodLog } from '../../src/services/food-log.service.js';
import { planAccessOf, planStatusOf, startPlanForCoach } from '../../src/services/plan-lifecycle.service.js';
import { getRewards } from '../../src/services/rewards.service.js';
import { resetStorage } from '../../src/services/storage/index.js';
import { planTimezoneUpdate } from '../../src/services/user-timezone.service.js';
import {
  getMemberWeeklyUpdate,
  removeMemberWeeklyUpdateMedia,
  setMemberWeeklyUpdateMedia,
  submitMemberWeeklyUpdate,
} from '../../src/services/weekly-update.service.js';
import { enrollmentLifecycle } from '../../src/models/enrolled-client.model.js';
import { startOfStorageDay, startOfUserDay, userToday } from '../../src/utils/user-timezone.js';
import { clearTestDb, connectTestDb, disconnectTestDb, seedActivePlan, startTestServer } from '../helpers/test-server.js';

/**
 * Per-user timezones (docs/timezone.md) for everything that is "the member's
 * today": Intake 3/day, Daily Update (+ the `today` alias and its 5 coins),
 * Weekly Update, plan access and expiry - in the member's own IANA zone, DST
 * included, with the day-key floor so a timezone switch never reopens a day.
 * Coach Start stays IST: Day 1 is tomorrow in India wherever anyone is.
 */
let server;
let rice;
let uploadRoot;

const ZONES = ['Asia/Kolkata', 'America/New_York', 'Europe/London', 'Asia/Dubai', 'UTC'];
const MINUTE = 60_000;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
let seq = 0;
const seedUser = (name, timezone = null, roles = ['user', 'client'], extra = {}) => {
  seq += 1;
  const phone = `9187700${String(seq).padStart(5, '0')}`;
  return User.create({
    phone: { raw: phone, normalized: phone },
    profile: { name, gender: 'male', fitnessProfile: { height: 180 } },
    roles,
    status: 'active',
    timezone,
    timezoneSource: timezone ? 'device' : null,
    ...extra,
  });
};

/** 23:59 local on [day] / 00:01 local on [day], in [tz] (DST-correct). */
const lastMinuteOf = (day, tz) => new Date(startOfUserDay(nextDay(day), tz).getTime() - MINUTE);
const firstMinuteOf = (day, tz) => new Date(startOfUserDay(day, tz).getTime() + MINUTE);
const nextDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const prevDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
/** [minutes] after local midnight starting [day] in [tz] - real elapsed minutes. */
const localPlus = (day, tz, minutes) => new Date(startOfUserDay(day, tz).getTime() + minutes * MINUTE);

const intakeBody = (grams = 100, extra = {}) => ({
  meals: [{ meal: 1, foods: [{ entryId: 'e1', foodId: String(rice._id), qty: grams }] }],
  memberGoal: null,
  day: null,
  submissionId: null,
  ...extra,
});
const intake = (user, now, extra = {}, grams = 100) => submitFoodLog(user._id, intakeBody(grams, extra), { now });
const duBody = (extra = {}) => ({
  weightKg: 80,
  workoutMinutes: 60,
  steps: 8000,
  calorieOut: { bmr: 1542, tef: 220, eat: 150, neat: 144 },
  submissionId: null,
  ...extra,
});
const limitReached = (e) => e.statusCode === 429 && e.code === 'INTAKE_DAILY_LIMIT_REACHED';
const notActive = (e) => e.statusCode === 403 && e.code === 'INTAKE_PLAN_NOT_ACTIVE';
const coinsOf = async (user) => (await GoGetFitCoins.findOne({ clientId: user._id }).lean())?.balance ?? 0;

/** Persists what the timezone policy decides for [reported] at [now] - the real middleware rule. */
const reportZone = async (user, reported, now) => {
  const fresh = await User.findById(user._id).lean();
  const update = planTimezoneUpdate(fresh, reported, now);
  if (update) await User.updateOne({ _id: user._id }, update);
  return update;
};

const jpeg = (fill = 0x01) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, fill)]);
const MEASUREMENTS = {
  weightKg: 70.5, neckCm: 38.3, chestCm: 95.6, rightArmFlexedCm: 32.2, leftArmFlexedCm: 32.5,
  waistCm: 85.3, hipsCm: 95.4, rightThighCm: 55.5, leftThighCm: 55.2,
};

before(async () => {
  uploadRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ggf-user-timezone-'));
  env.storage.localRoot = uploadRoot;
  resetStorage();
  await connectTestDb();
  await WeeklyUpdate.syncIndexes();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  await WorkoutPlan.deleteMany({});
  rice = await Food.create({ name: 'Rice', foodType: 'Vegetarian', servingUnit: 'Grams', servingQuantity: 100, calories: 113, fat: 3.5, carbs: 19, protein: 2 });
});

after(async () => {
  await WorkoutPlan.deleteMany({});
  await server.close();
  await disconnectTestDb();
  await fs.rm(uploadRoot, { recursive: true, force: true });
});

// ─── Intake ─────────────────────────────────────────────────────────────────

test('Intake: the day turns at the member\'s own midnight (23:59 vs 00:01) in Kolkata, New York, London, Dubai and UTC', async () => {
  const day = '2026-11-10';
  for (const tz of ZONES) {
    const member = await seedUser(`m-${tz}`, tz);
    await seedActivePlan(member);
    const late = await intake(member, lastMinuteOf(day, tz));
    assert.equal(late.date, day, `${tz} 23:59`);
    assert.equal(late.timezone, tz);
    const early = await intake(member, firstMinuteOf(nextDay(day), tz));
    assert.equal(early.date, nextDay(day), `${tz} 00:01`);
    const stored = await FoodLog.find({ clientId: member._id }).sort({ logDate: 1 }).lean();
    assert.deepEqual(stored.map((d) => [d.logDate, d.timezone]), [[day, tz], [nextDay(day), tz]], tz);
  }
});

test('Intake: an account with no zone keeps the IST day exactly as before', async () => {
  const member = await seedUser('legacy');
  await seedActivePlan(member);
  // 18:29:59Z is 23:59:59 IST; the same instant is 13:29 in New York.
  const res = await intake(member, new Date('2026-10-20T18:29:59.000Z'));
  assert.equal(res.date, '2026-10-20');
  assert.equal(res.timezone, 'Asia/Kolkata');
  assert.equal((await intake(member, new Date('2026-10-20T18:30:00.000Z'))).date, '2026-10-21');
});

test('Intake: 3 a local day for a New York member, the 4th refused - though IST and UTC already moved on - and their next midnight resets', async () => {
  const tz = 'America/New_York';
  const member = await seedUser('ny', tz);
  await seedActivePlan(member);
  const day = '2026-11-10';
  // 09:00, 20:00 and 23:59 New York: the last two are already the 11th in IST and UTC.
  const left = [];
  for (const now of [localPlus(day, tz, 9 * 60), localPlus(day, tz, 20 * 60), lastMinuteOf(day, tz)]) {
    const res = await intake(member, now);
    assert.equal(res.date, day);
    left.push(res.submissions.remaining);
  }
  assert.deepEqual(left, [2, 1, 0]);
  await assert.rejects(intake(member, lastMinuteOf(day, tz)), limitReached);
  const fresh = await intake(member, firstMinuteOf(nextDay(day), tz));
  assert.equal(fresh.date, nextDay(day));
  assert.equal(fresh.submissions.remaining, 2);
});

test('Intake: concurrent submissions of a New York member late in their day never exceed three', async () => {
  const tz = 'America/New_York';
  const member = await seedUser('ny', tz);
  await seedActivePlan(member);
  const now = localPlus('2026-11-10', tz, 23 * 60 + 30);
  const results = await Promise.allSettled([1, 2, 3, 4, 5, 6, 7].map((i) => intake(member, now, { submissionId: `tap-${i}` }, 100 + i)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => limitReached(r.reason)));
  const docs = await FoodLog.find({ clientId: member._id }).lean();
  assert.equal(docs.length, 1);
  assert.deepEqual([docs[0].logDate, docs[0].submissionCount], ['2026-11-10', 3]);
});

test('Intake: DST spring-forward and fall-back days in New York and London are one day each, midnight to midnight', async () => {
  const cases = [
    { tz: 'America/New_York', day: '2026-03-08', hours: 23 },
    { tz: 'America/New_York', day: '2026-11-01', hours: 25 },
    { tz: 'Europe/London', day: '2026-03-29', hours: 23 },
    { tz: 'Europe/London', day: '2026-10-25', hours: 25 },
  ];
  for (const { tz, day, hours } of cases) {
    const length = (startOfUserDay(nextDay(day), tz) - startOfUserDay(day, tz)) / 3_600_000;
    assert.equal(length, hours, `${tz} ${day} is ${hours}h long`);
    const member = await seedUser(`dst-${tz}-${day}`, tz);
    await seedActivePlan(member);
    assert.equal((await intake(member, lastMinuteOf(prevDay(day), tz))).date, prevDay(day), `${tz} 23:59 before`);
    assert.equal((await intake(member, firstMinuteOf(day, tz))).date, day, `${tz} 00:01`);
    // 22h30 of real time after midnight: still the DST day on both kinds of day.
    assert.equal((await intake(member, localPlus(day, tz, 22 * 60 + 30))).date, day, `${tz} +22h30`);
    assert.equal((await intake(member, lastMinuteOf(day, tz))).date, day, `${tz} 23:59`);
    await assert.rejects(intake(member, lastMinuteOf(day, tz)), limitReached, `${tz} 4th on the DST day`);
    assert.equal((await intake(member, firstMinuteOf(nextDay(day), tz))).date, nextDay(day), `${tz} next 00:01`);
  }
});

test('Intake: a stale screen from the member\'s previous local day is refused (FOOD_LOG_DAY_CHANGED), by their zone', async () => {
  const tz = 'America/New_York';
  const member = await seedUser('ny', tz);
  await seedActivePlan(member);
  const now = firstMinuteOf('2026-11-11', tz);
  await assert.rejects(intake(member, now, { day: '2026-11-10' }), (e) => e.code === 'FOOD_LOG_DAY_CHANGED');
  // The IST day (already the 11th since 10:30 NY yesterday) is not what counts: 23:59 NY on the 10th accepts day=10th.
  assert.equal((await intake(member, lastMinuteOf('2026-11-10', tz), { day: '2026-11-10' })).date, '2026-11-10');
  const view = await getFoodLogForDay(member._id, { now: lastMinuteOf('2026-11-10', tz) });
  assert.deepEqual([view.today, view.timezone], ['2026-11-10', tz]);
});

// ─── Daily Update and rewards ───────────────────────────────────────────────

test('Daily Update over HTTP: PUT/GET `today` resolve the member\'s day on the server; another explicit date is 409 with `today`', async () => {
  const tz = 'America/New_York';
  const member = await seedUser('ny', tz);
  await seedActivePlan(member);
  const now = new Date();
  const today = userToday(now, tz);
  await intake(member, now, {}, 1000);
  const headers = { 'X-Timezone': tz };
  const put = await server.request('PUT', '/api/users/me/daily-updates/today', { body: duBody(), token: tokenFor(member), headers });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.deepEqual([put.body.data.date, put.body.data.today, put.body.data.timezone], [today, today, tz]);
  assert.equal(put.headers['x-user-today'], today);
  assert.equal(put.headers['x-user-timezone'], tz);
  assert.equal((await DailyUpdate.findOne({ clientId: member._id }).lean()).timezone, tz);

  const get = await server.request('GET', '/api/users/me/daily-updates/today', { token: tokenFor(member), headers });
  assert.equal(get.status, 200);
  assert.equal(get.body.data.date, today);
  assert.equal(get.body.data.dailyUpdate.date, today);

  // The same day spelled out is accepted (compatibility); any other is not.
  assert.equal((await server.request('PUT', `/api/users/me/daily-updates/${today}`, { body: duBody(), token: tokenFor(member), headers })).status, 200);
  const closed = await server.request('PUT', `/api/users/me/daily-updates/${prevDay(today)}`, { body: duBody(), token: tokenFor(member), headers });
  assert.equal(closed.status, 409);
  assert.equal(closed.body.error.code, 'DAILY_UPDATE_DAY_CLOSED');
  assert.deepEqual(closed.body.error.details, { today });
  assert.equal((await server.request('PUT', '/api/users/me/daily-updates/2026-02-30', { body: duBody(), token: tokenFor(member), headers })).status, 400);
});

test('Daily Update: the `today` alias and the explicit date follow a London member\'s midnight; 23:59 and 00:01 are different days', async () => {
  const tz = 'Europe/London';
  const member = await seedUser('ldn', tz);
  await seedActivePlan(member);
  const day = '2026-10-25'; // the fall-back day
  await intake(member, lastMinuteOf(day, tz), {}, 1000);
  const late = await submitDailyUpdate(member._id, 'today', duBody(), { now: lastMinuteOf(day, tz) });
  assert.deepEqual([late.date, late.timezone, late.rewards.rewardAwarded], [day, tz, true]);
  // 00:01 the next London day: yesterday is closed, with the new day named.
  await assert.rejects(
    submitDailyUpdate(member._id, day, duBody(), { now: firstMinuteOf(nextDay(day), tz) }),
    (e) => e.statusCode === 409 && e.code === 'DAILY_UPDATE_DAY_CLOSED' && e.details?.today === nextDay(day),
  );
  // Its Intake is on the new day too - none yet, so the Daily Update waits for it.
  await assert.rejects(
    submitDailyUpdate(member._id, 'today', duBody(), { now: firstMinuteOf(nextDay(day), tz) }),
    (e) => e.code === 'DAILY_UPDATE_INTAKE_REQUIRED',
  );
  const read = await getDailyUpdateForDay(member._id, { date: 'today', now: firstMinuteOf(nextDay(day), tz) });
  assert.deepEqual([read.date, read.dailyUpdate], [nextDay(day), null]);
});

test('Coins: 5 once per local day for a New York member - repeats, retries and concurrent submissions add nothing more', async () => {
  const tz = 'America/New_York';
  const member = await seedUser('ny', tz);
  await seedActivePlan(member);
  const day = '2026-11-10';
  const at = localPlus(day, tz, 22 * 60); // 22:00 NY = 08:30 IST on the 11th
  await intake(member, at, {}, 1000);
  const first = await submitDailyUpdate(member._id, 'today', duBody({ submissionId: 'a' }), { now: at });
  assert.deepEqual([first.date, first.rewards.rewardAwarded, first.rewards.coins.balance], [day, true, 5]);
  const retry = await submitDailyUpdate(member._id, 'today', duBody({ submissionId: 'a' }), { now: at });
  assert.deepEqual([retry.rewards.rewardAwarded, retry.submissions.used], [false, 1]);
  const again = await submitDailyUpdate(member._id, day, duBody({ submissionId: 'b' }), { now: lastMinuteOf(day, tz) });
  assert.deepEqual([again.rewards.rewardAwarded, again.submissions.used], [false, 2]);
  assert.equal(await coinsOf(member), 5);

  // The next New York day: concurrent submissions, one reward.
  const next = localPlus(nextDay(day), tz, 60);
  await intake(member, next, {}, 1000);
  const results = await Promise.allSettled(['x', 'y', 'z'].map((id) => submitDailyUpdate(member._id, 'today', duBody({ submissionId: id }), { now: next })));
  const ok = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  assert.equal(ok.length, 3);
  assert.equal(ok.filter((r) => r.rewards?.rewardAwarded).length, 1);
  assert.ok(ok.every((r) => r.date === nextDay(day)));
  assert.equal(await coinsOf(member), 10);
  assert.equal((await getRewards(member._id, next, tz)).currentStreak, 2);
});

test('Timezone change mid-day (pending): no 4th Intake and no second reward for the same real day; the new zone\'s next midnight is a new day', async () => {
  const member = await seedUser('traveller', 'Asia/Kolkata');
  await seedActivePlan(member);
  const day = '2026-11-10';
  const ist = 'Asia/Kolkata';
  const ny = 'America/New_York';
  for (const h of [8, 13, 20]) await intake(member, localPlus(day, ist, h * 60), {}, 1000);
  const du = await submitDailyUpdate(member._id, 'today', duBody(), { now: localPlus(day, ist, 20 * 60 + 30) });
  assert.equal(du.rewards.rewardAwarded, true);

  // 21:00 IST the phone reports New York: pending until IST midnight.
  const update = await reportZone(member, ny, localPlus(day, ist, 21 * 60));
  assert.equal(update.$set.timezonePending.timezone, ny);
  assert.equal(update.$set.timezonePending.effectiveAt.toISOString(), startOfUserDay(nextDay(day), ist).toISOString());
  await assert.rejects(intake(member, localPlus(day, ist, 21 * 60 + 30)), limitReached, 'still the IST day');

  // 00:30 IST on the 11th = 14:00 NY on the 10th: New York governs, and its
  // day is the 10th - the day already used. Nothing reopens.
  const afterSwitch = localPlus(nextDay(day), ist, 30);
  assert.equal(userToday(afterSwitch, ny), day);
  await assert.rejects(intake(member, afterSwitch), limitReached, 'no 4th Intake for the real day');
  const second = await submitDailyUpdate(member._id, 'today', duBody(), { now: afterSwitch });
  assert.deepEqual([second.date, second.timezone, second.rewards.rewardAwarded], [day, ny, false]);
  assert.equal(await coinsOf(member), 5);

  // Midnight in New York: the 11th starts, with its own 3 and its own reward.
  const nyNext = firstMinuteOf(nextDay(day), ny);
  const fresh = await intake(member, nyNext, {}, 1000);
  assert.deepEqual([fresh.date, fresh.timezone, fresh.submissions.remaining], [nextDay(day), ny, 2]);
  assert.equal((await submitDailyUpdate(member._id, 'today', duBody(), { now: nyNext })).rewards.rewardAwarded, true);
  assert.equal(await coinsOf(member), 10);
});

test('Westward switch cannot reopen a used day (day-key floor): Dubai → New York stays on the Dubai day until New York reaches it', async () => {
  const member = await seedUser('west', 'Asia/Dubai');
  await seedActivePlan(member);
  const dubai = 'Asia/Dubai';
  const ny = 'America/New_York';
  // 01:00 Dubai on the 11th (= 16:00 NY on the 10th): three Intakes and a reward on the 11th.
  const used = localPlus('2026-11-11', dubai, 60);
  for (let i = 0; i < 3; i += 1) await intake(member, used, {}, 1000 + i);
  assert.equal((await submitDailyUpdate(member._id, 'today', duBody(), { now: used })).rewards.rewardAwarded, true);
  // Whatever moves the account to New York (even at once), its 10th is not offered again.
  await User.updateOne({ _id: member._id }, { $set: { timezone: ny } });
  const later = new Date(used.getTime() + 60 * MINUTE); // 17:00 NY on the 10th
  assert.equal(userToday(later, ny), '2026-11-10');
  await assert.rejects(intake(member, later), limitReached);
  assert.equal((await getFoodLogForDay(member._id, { now: later })).today, '2026-11-11');
  await assert.rejects(
    submitDailyUpdate(member._id, '2026-11-10', duBody(), { now: later }),
    (e) => e.code === 'DAILY_UPDATE_DAY_CLOSED' && e.details?.today === '2026-11-11',
  );
  const du = await submitDailyUpdate(member._id, 'today', duBody(), { now: later });
  assert.deepEqual([du.date, du.rewards.rewardAwarded], ['2026-11-11', false]);
  assert.equal(await coinsOf(member), 5);
  assert.equal(await FoodLog.countDocuments({ clientId: member._id }), 1);
  // New York's own 12th is a new day.
  assert.equal((await intake(member, firstMinuteOf('2026-11-12', ny))).date, '2026-11-12');
});

// ─── Weekly Update ──────────────────────────────────────────────────────────

test('Weekly Update: `today` (or no reportDate) is the New York member\'s day; the IST day is closed with `today` named', async () => {
  const tz = 'America/New_York';
  const member = await seedUser('ny', tz);
  await seedActivePlan(member);
  const day = '2026-11-10';
  const now = localPlus(day, tz, 22 * 60); // 22:00 NY = the 11th in IST
  for (const [i, slot] of ['front', 'side', 'back'].entries()) {
    const res = await setMemberWeeklyUpdateMedia(member._id, 'today', slot, jpeg(i + 1), { now });
    assert.equal(res.weeklyUpdate.reportDate, day);
    assert.equal(res.weeklyUpdate.timezone, tz);
  }
  await setMemberWeeklyUpdateMedia(member._id, 'today', 'video', Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64, 5)]), { now });
  const removed = await removeMemberWeeklyUpdateMedia(member._id, 'today', 'video', { now });
  assert.equal(removed.weeklyUpdate.progressMedia.video ?? null, null);
  await assert.rejects(
    setMemberWeeklyUpdateMedia(member._id, '2026-11-11', 'front', jpeg(), { now }),
    (e) => e.statusCode === 409 && e.code === 'WEEKLY_UPDATE_DAY_CLOSED' && e.details?.today === day,
  );
  await assert.rejects(
    submitMemberWeeklyUpdate(member._id, { reportDate: '2026-11-11', measurements: MEASUREMENTS }, { now }),
    (e) => e.code === 'WEEKLY_UPDATE_DAY_CLOSED' && e.details?.today === day,
  );
  const { weeklyUpdate, created } = await submitMemberWeeklyUpdate(member._id, { measurements: MEASUREMENTS }, { now });
  assert.deepEqual([created, weeklyUpdate.reportDate, weeklyUpdate.status, weeklyUpdate.timezone], [true, day, 'submitted', tz]);
  const read = await getMemberWeeklyUpdate(member._id, 'today', { now });
  assert.deepEqual([read.today, read.weeklyUpdate.reportDate], [day, day]);
});

test('Weekly Update over HTTP: PUT /today/media/:slot and POST without reportDate use the member\'s zone', async () => {
  const tz = 'Asia/Dubai';
  const member = await seedUser('dxb', tz);
  await seedActivePlan(member);
  const token = tokenFor(member);
  const today = userToday(new Date(), tz);
  for (const [i, slot] of ['front', 'side', 'back'].entries()) {
    const res = await fetch(`${server.baseUrl}/api/users/me/weekly-updates/today/media/${slot}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg', Authorization: `Bearer ${token}`, 'X-Timezone': tz },
      body: jpeg(i + 1),
    });
    assert.equal(res.status, 200, await res.text());
  }
  const post = await server.request('POST', '/api/users/me/weekly-updates', { body: { reportDate: 'today', measurements: MEASUREMENTS }, token, headers: { 'X-Timezone': tz } });
  assert.equal(post.status, 201, JSON.stringify(post.body));
  assert.equal(post.body.data.weeklyUpdate.reportDate, today);
  const del = await server.request('DELETE', '/api/users/me/weekly-updates/today/media/front', { token, headers: { 'X-Timezone': tz } });
  assert.equal(del.status, 404, 'the submitted update is no longer a draft');
  const get = await server.request('GET', '/api/users/me/weekly-updates/today', { token, headers: { 'X-Timezone': tz } });
  assert.equal(get.status, 200);
  assert.deepEqual([get.body.data.today, get.body.data.weeklyUpdate.reportDate], [today, today]);
});

// ─── Plan access and lifecycle ──────────────────────────────────────────────

test('Plan access: active through the member\'s own last day, ending at their local midnight - New York, London, Dubai, Kolkata', async () => {
  const start = '2026-11-01';
  const end = '2026-11-10';
  for (const tz of ['America/New_York', 'Europe/London', 'Asia/Dubai', 'Asia/Kolkata']) {
    const member = await seedUser(`p-${tz}`, tz);
    await EnrolledClient.create({
      userId: member._id, planId: (await GogetfitPlan.create({ name: `P ${tz}`, planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: 2, personsAllowed: 1, pricing: { basePrice: 1, reward: 0 } }))._id,
      enrollDate: new Date('2026-10-01'), hasStarted: true, startDate: startOfStorageDay(start), endDate: startOfStorageDay(end),
    });
    // First day: 23:59 the evening before is scheduled (no coach Start instant), 00:01 is active.
    assert.equal((await planAccessOf(member._id, lastMinuteOf(prevDay(start), tz), tz)).access.planActive, false, `${tz} before`);
    assert.equal((await planAccessOf(member._id, firstMinuteOf(start, tz), tz)).access.planActive, true, `${tz} first`);
    // Last day, 23:59 local: still active, and Intake saves on it.
    const lastMinute = lastMinuteOf(end, tz);
    const { access } = await planAccessOf(member._id, lastMinute, tz);
    assert.deepEqual([access.status, access.planActive, access.planStartDate, access.planEndDate], ['active', true, start, end], tz);
    assert.equal((await intake(member, lastMinute)).date, end, `${tz} last-day Intake`);
    // 00:01 the next local day: over, and Intake is refused.
    assert.equal((await planAccessOf(member._id, firstMinuteOf(nextDay(end), tz), tz)).access.planActive, false, `${tz} after`);
    await assert.rejects(intake(member, firstMinuteOf(nextDay(end), tz)), notActive, `${tz} after`);
    // plan-status: refresh at the member's own midnight after the last day.
    const status = await planStatusOf(member._id, lastMinute, tz);
    assert.deepEqual(
      [status.lifecycle, status.serverToday, status.timezone, status.refreshAt],
      ['active', end, tz, startOfUserDay(nextDay(end), tz).toISOString()],
      tz,
    );
  }
});

test('Plan access: callers without a zone keep IST (unchanged); the New York member\'s last evening is IST\'s next morning', async () => {
  const member = await seedUser('ny', 'America/New_York');
  await EnrolledClient.create({
    userId: member._id, planId: (await GogetfitPlan.create({ name: 'P', planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: 2, personsAllowed: 1, pricing: { basePrice: 1, reward: 0 } }))._id,
    enrollDate: new Date('2026-10-01'), hasStarted: true, startDate: startOfStorageDay('2026-11-01'), endDate: startOfStorageDay('2026-11-10'),
  });
  const evening = localPlus('2026-11-10', 'America/New_York', 20 * 60); // 06:30 IST on the 11th
  assert.equal((await planAccessOf(member._id, evening)).access.planActive, false, 'IST default: over');
  assert.equal((await planAccessOf(member._id, evening, 'America/New_York')).access.planActive, true, 'member zone: last day');
  const doc = await EnrolledClient.findOne({ userId: member._id }).lean();
  assert.equal(enrollmentLifecycle(doc, evening), 'completed');
  assert.equal(enrollmentLifecycle(doc, evening, 'America/New_York'), 'active');
});

test('Coach views a client by the client\'s zone (no N+1): Client enrollments show the New York client active on their last evening', async () => {
  const coachUser = await seedUser('coach', 'Asia/Kolkata', ['user', 'coach']);
  const coach = await Coach.create({ userId: coachUser._id, profile: { level: 'LEVEL 1' } });
  const member = await seedUser('ny', 'America/New_York');
  const plan = await GogetfitPlan.create({ name: 'P', planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: 2, personsAllowed: 1, pricing: { basePrice: 1, reward: 0 } });
  await EnrolledClient.create({
    userId: member._id, planId: plan._id, coachId: coach._id, enrollDate: new Date('2026-10-01'), hasStarted: true,
    startDate: startOfStorageDay('2026-11-01'), endDate: startOfStorageDay('2026-11-10'),
  });
  const evening = localPlus('2026-11-10', 'America/New_York', 20 * 60);
  const res = await getClientEnrollmentsForCoachUser(coachUser._id, String(member._id), evening);
  assert.deepEqual([res.enrollments[0].lifecycle, res.enrollments[0].status, res.enrollments[0].isCurrent], ['active', 'active', true]);
  const after = firstMinuteOf('2026-11-11', 'America/New_York');
  const ended = await getClientEnrollmentsForCoachUser(coachUser._id, String(member._id), after);
  assert.deepEqual([ended.enrollments[0].lifecycle, ended.enrollments[0].isCurrent], ['completed', false]);
});

test('Coach Start while coach and member are outside India: Day 1 is still tomorrow in IST', async () => {
  const coachUser = await seedUser('coach-ny', 'America/New_York', ['user', 'coach']);
  const coach = await Coach.create({ userId: coachUser._id, profile: { level: 'LEVEL 1' } });
  for (const [tz, nowIso, firstDay, lastDay] of [
    // 20:00Z: 15:00 in New York on the 18th, 01:30 IST on the 19th - Day 1 is the IST 20th.
    ['America/New_York', '2026-11-18T20:00:00.000Z', '2026-11-20', '2027-02-11'],
    // 21:00Z: 21:00 in London on the 18th, 02:30 IST on the 19th.
    ['Europe/London', '2026-11-18T21:00:00.000Z', '2026-11-20', '2027-02-11'],
    // 19:00Z: 23:00 in Dubai on the 18th, 00:30 IST on the 19th.
    ['Asia/Dubai', '2026-11-18T19:00:00.000Z', '2026-11-20', '2027-02-11'],
  ]) {
    const member = await seedUser(`m-${tz}`, tz);
    const plan = await GogetfitPlan.create({ name: `12 ${tz}`, planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: 12, personsAllowed: 1, pricing: { basePrice: 1, reward: 0 } });
    const enrollment = await EnrolledClient.create({ userId: member._id, planId: plan._id, coachId: coach._id, enrollDate: new Date('2026-11-01'), hasStarted: false });
    seq += 1;
    await DietPlan.create({
      planId: `app:tz:${seq}`, clientId: member._id, enrollmentId: enrollment._id, coachId: coach._id, name: 'Cut',
      fromDate: startOfStorageDay(firstDay), toDate: startOfStorageDay(lastDay), assignedAt: new Date(nowIso),
      targets: { calories: 1800, fat: 50, carbs: 200, protein: 120 }, meals: [],
    });
    await WorkoutPlan.create({ planId: `wp:tz:${seq}`, clientId: member._id, coachId: coach._id, enrollmentId: enrollment._id, name: 'Strength', assignedAt: new Date(nowIso) });
    const now = new Date(nowIso);
    const started = await startPlanForCoach(coachUser._id, String(enrollment._id), { now });
    assert.deepEqual([started.planStartDate, started.planEndDate], [firstDay, lastDay], tz);
    assert.equal(started.startDate, startOfStorageDay(firstDay).toISOString());
    // In the member's zone Day 1 is still ahead; access opens at once (coach Start).
    assert.equal(started.lifecycle, 'scheduled', tz);
    const { access } = await planAccessOf(member._id, now, tz);
    assert.deepEqual([access.planActive, access.status, access.planStartDate], [true, 'scheduled', firstDay], tz);
  }
});
