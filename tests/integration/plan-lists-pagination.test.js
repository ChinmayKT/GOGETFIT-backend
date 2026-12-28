import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import jwt from 'jsonwebtoken';

import Coach from '../../src/models/coach.model.js';
import DietPlan from '../../src/models/diet-plan.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import User from '../../src/models/user.model.js';
import Workout from '../../src/models/workout.model.js';
import WorkoutPlan from '../../src/models/workout-plan.model.js';
import { listDietPlansForAdmin } from '../../src/services/diet-plan.service.js';
import { listWorkoutPlansForAdmin } from '../../src/services/workout-plan.service.js';
import { addCalendarDays, businessDayOf, startOfBusinessDay } from '../../src/utils/business-date.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * The 25-a-page standard on the plan lists: member Diet Plan History, the
 * coach's Assigned Plans (diet and workout), the member's workout plans, the
 * coach's diet / workout-plan libraries and the admin workout list. Every
 * page is at most 25, sizes are clamped (never refused), walks neither repeat
 * nor skip, derived fields (shown days) stay exact across pages, and the
 * token's scope is kept.
 */
let server;
let coachUser;
let coach;
let otherCoachUser;
let client;
let other;
let admin;
let enrollment;
let otherEnrollment;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
let seq = 0;
const seedUser = (roles, name) => {
  seq += 1;
  const phone = `9166300${String(seq).padStart(5, '0')}`;
  return User.create({ phone: { raw: phone, normalized: phone }, profile: { name }, roles, status: 'active' });
};
const get = (path, user) => server.request('GET', `/api/${path}`, { token: user ? tokenFor(user) : undefined });
const day = (d) => startOfBusinessDay(d);

/** Every page of [path] (which takes &page=), with its time. */
const walk = async (path, user, key) => {
  const started = performance.now();
  const pages = [];
  for (let page = 1; page < 1000; page += 1) {
    const res = await get(`${path}${path.includes('?') ? '&' : '?'}page=${page}`, user);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    pages.push(res.body.data);
    if (!res.body.data.pagination.hasMore) break;
  }
  const items = pages.flatMap((p) => p[key]);
  return { pages, items, ms: performance.now() - started };
};

const assertPages = (pages, key, total) => {
  for (const [i, p] of pages.entries()) {
    assert.ok(p[key].length <= 25, `page ${i + 1} has ${p[key].length}`);
    if (i < pages.length - 1) assert.equal(p[key].length, 25, 'every page but the last is full');
    assert.equal(p.pagination.pageSize, 25);
    assert.equal(p.pagination.total, total);
    assert.equal(p.pagination.page, i + 1);
  }
  assert.equal(pages.length, Math.max(1, Math.ceil(total / 25)));
};

const dietPlan = (o) => ({
  clientId: client._id,
  coachId: coach._id,
  name: 'Plan',
  targets: { calories: 1800, protein: 120, carbs: 200, fat: 60 },
  meals: [{ meal: 1, foods: [{ foodId: coach._id, qty: 200, portion: 100, servingUnit: 'Grams', calories: 100, fat: 1, carbs: 2, protein: 3 }] }],
  status: 'active',
  ...o,
});

const workoutPlan = (o) => ({
  clientId: client._id,
  coachId: coach._id,
  name: 'Workout',
  blocks: [{ blockId: 'block-1', name: 'Block 1', order: 0, exercises: [{ workoutId: coach._id, name: 'Squat', setsRaw: '3', repsRaw: '12' }] }],
  status: 'active',
  ...o,
});

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  await Promise.all([WorkoutPlan.deleteMany({}), Workout.deleteMany({}), DietPlan.deleteMany({})]);
  const gp = await GogetfitPlan.create({ name: '12 WEEKS', planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: 12, personsAllowed: 1, pricing: { basePrice: 4999, reward: 0 } });
  coachUser = await seedUser(['user', 'coach'], 'Prajwal');
  coach = await Coach.create({ userId: coachUser._id, profile: { level: 'LEVEL 1' } });
  otherCoachUser = await seedUser(['user', 'coach'], 'Siri');
  const otherCoach = await Coach.create({ userId: otherCoachUser._id, profile: { level: 'LEVEL 1' } });
  client = await seedUser(['user', 'client'], 'Chethan');
  other = await seedUser(['user', 'client'], 'Bob');
  admin = await seedUser(['user', 'admin'], 'Admin');
  enrollment = await EnrolledClient.create({ userId: client._id, planId: gp._id, coachId: coach._id, enrollDate: new Date('2020-01-01'), hasStarted: true, isDeleted: false });
  otherEnrollment = await EnrolledClient.create({ userId: other._id, planId: gp._id, coachId: otherCoach._id, enrollDate: new Date('2020-01-01'), hasStarted: true, isDeleted: false });
});

after(async () => {
  await server.close();
  await disconnectTestDb();
});

// ─── Diet Plan History (member) and Assigned Plans → Diet (coach) ──────────

/**
 * 120 logical plans (some in two runs, overlapping their neighbours so newer
 * plans take days from older ones), all finished; plus one current plan and
 * another member's plans that must never appear.
 */
const seedDietHistory = async () => {
  const docs = [];
  for (let i = 0; i < 120; i += 1) {
    const from = addCalendarDays('2021-01-01', i * 5);
    // Each plan runs 7 days: the next one (assigned later) takes its last 2.
    docs.push(dietPlan({ planId: `p:${String(i).padStart(3, '0')}`, name: `Plan ${i}`, fromDate: day(from), toDate: day(addCalendarDays(from, 6)), assignedAt: new Date(Date.UTC(2021, 0, 1, 0, i)) }));
    // Every third plan has a second, earlier run with a gap - same planId.
    if (i % 3 === 0) docs.push(dietPlan({ planId: `p:${String(i).padStart(3, '0')}`, name: `Plan ${i}`, fromDate: day(addCalendarDays(from, -40)), toDate: day(addCalendarDays(from, -39)), assignedAt: new Date(Date.UTC(2021, 0, 1, 0, i)) }));
  }
  // Same last day as p:119 - the assignedAt tie-break orders them.
  docs.push(dietPlan({ planId: 'p:twin', name: 'Twin', fromDate: day(addCalendarDays('2021-01-01', 119 * 5 + 6)), toDate: day(addCalendarDays('2021-01-01', 119 * 5 + 6)), assignedAt: new Date('2020-01-01') }));
  const today = businessDayOf(new Date());
  docs.push(dietPlan({ planId: 'p:current', name: 'Current', fromDate: day(addCalendarDays(today, -1)), toDate: day(addCalendarDays(today, 5)), assignedAt: new Date() }));
  docs.push(dietPlan({ clientId: other._id, planId: 'p:other', name: 'Bob plan', fromDate: day('2021-02-01'), toDate: day('2021-02-03'), assignedAt: new Date('2021-01-30') }));
  await DietPlan.insertMany(docs);
};

/** What the member saw per plan, from the admin read's full schedule (the unpaged reference). */
const shownDaysByPlan = async () => {
  const { dietPlans, schedule } = await listDietPlansForAdmin(String(client._id));
  const planOf = new Map(dietPlans.map((p) => [p.id, p.planId]));
  const days = new Map();
  for (const s of schedule) {
    for (let d = s.from; d <= s.to; d = addCalendarDays(d, 1)) {
      const planId = planOf.get(s.dietPlanId);
      days.set(planId, (days.get(planId) ?? 0) + 1);
    }
  }
  return days;
};

test('member Diet Plan History: 25 a page, a full walk equals the dataset, shown days exact across pages', async (t) => {
  await seedDietHistory();
  const first = await get('users/me/diet-plans/history', client);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.data.plans.length, 25, 'default size 25');
  assert.deepEqual(first.body.data.pagination, { page: 1, pageSize: 25, limit: 25, total: 121, totalPages: 5, hasMore: true });
  // Newest first; the twin shares p:119's last day and was assigned earlier.
  assert.deepEqual(first.body.data.plans.slice(0, 3).map((p) => p.planId), ['p:119', 'p:twin', 'p:118']);
  assert.ok(!('meals' in first.body.data.plans[0]), 'summary fields only');
  assert.deepEqual(first.body.data.plans[0].totals, { calories: 200, protein: 6, carbs: 4, fat: 2 });

  const clamped = await get('users/me/diet-plans/history?pageSize=500', client);
  assert.equal(clamped.status, 200);
  assert.equal(clamped.body.data.plans.length, 25, 'oversized clamped to 25');
  assert.equal((await get('users/me/diet-plans/history?page=x', client)).status, 400);

  const { pages, items, ms } = await walk('users/me/diet-plans/history', client, 'plans');
  t.diagnostic(`diet history walk: 121 plans, ${pages.length} pages, ${ms.toFixed(1)} ms`);
  assertPages(pages, 'plans', 121);
  const ids = items.map((p) => p.planId);
  assert.equal(new Set(ids).size, 121, 'no duplicates');
  assert.ok(!ids.includes('p:current'), 'a current plan is not History');
  assert.ok(!ids.includes('p:other'), 'another member\'s plan is never listed');
  for (let i = 1; i < items.length; i += 1) assert.ok(items[i - 1].latestDate >= items[i].latestDate, 'newest first across pages');

  // shown: what the unpaged schedule says, for every plan on every page.
  const expected = await shownDaysByPlan();
  for (const p of items) assert.equal(p.shownDays, expected.get(p.planId) ?? 0, p.planId);
  const p3 = items.find((p) => p.planId === 'p:003');
  assert.equal(p3.coverage.length, 2, 'a gap stays a gap');
  assert.equal(p3.coveredDays, 9);
  assert.equal(p3.shownDays, 7, 'the next plan took 2 of its days');
});

test('coach Assigned Plans → Diet: 25 a page, current plans included, scope kept', async (t) => {
  await seedDietHistory();
  const path = `coach/enrollments/${enrollment._id}/diet-plans`;
  const { pages, items, ms } = await walk(path, coachUser, 'plans');
  t.diagnostic(`coach diet plans walk: 122 plans, ${pages.length} pages, ${ms.toFixed(1)} ms`);
  assertPages(pages, 'plans', 122);
  assert.equal(items[0].planId, 'p:current', 'the current plan first (latest last day)');
  assert.equal(new Set(items.map((p) => p.planId)).size, 122);
  assert.ok(!items.some((p) => p.planId === 'p:other'));

  // Another coach's client: not found on every page; a page number cannot widen it.
  assert.equal((await get(`coach/enrollments/${otherEnrollment._id}/diet-plans?page=2`, coachUser)).status, 404);
  assert.equal((await get(`${path}?page=2`, otherCoachUser)).status, 404);
  assert.equal((await get(`${path}?page=2`, client)).status, 403);
  assert.equal((await get(`${path}?page=2`)).status, 401);
});

test('Diet history: unstarted enrollment plans stay out of the member\'s pages, listed for the coach', async () => {
  await seedDietHistory();
  const gp = await GogetfitPlan.findOne().lean();
  const pending = await EnrolledClient.create({ userId: client._id, planId: gp._id, coachId: coach._id, enrollDate: new Date('2024-01-01'), hasStarted: false, isDeleted: false });
  await DietPlan.create(dietPlan({ planId: 'p:pending', name: 'Pending', enrollmentId: pending._id, fromDate: day('2023-01-01'), toDate: day('2023-01-05'), assignedAt: new Date('2022-12-30') }));
  const member = await walk('users/me/diet-plans/history', client, 'plans');
  assert.ok(!member.items.some((p) => p.planId === 'p:pending'));
  assert.equal(member.pages[0].pagination.total, 121);
  const coachView = await walk(`coach/enrollments/${enrollment._id}/diet-plans`, coachUser, 'plans');
  const pendingItem = coachView.items.find((p) => p.planId === 'p:pending');
  assert.ok(pendingItem, 'the coach still lists it');
  assert.equal(pendingItem.shownDays, 0, 'never shown to the member');
});

// ─── Assigned Plans → Workout (coach) and the member's workout plans ───────

/** 110 plans, each 4 days, overlapping the next; every 7th archived; plus another member's. */
const seedWorkoutPlans = async () => {
  const docs = [];
  for (let i = 0; i < 110; i += 1) {
    const days = [0, 1, 2, 3].map((k) => day(addCalendarDays('2022-01-01', i * 3 + k)));
    docs.push(workoutPlan({
      planId: `w:${String(i).padStart(3, '0')}`,
      name: `W ${i}`,
      selectedDates: days,
      fromDate: days[0],
      toDate: days[3],
      // Several share an assignedAt: _id breaks the tie.
      assignedAt: new Date(Date.UTC(2022, 0, 1, 0, Math.floor(i / 2))),
      status: i % 7 === 0 ? 'archived' : 'active',
    }));
  }
  docs.push(workoutPlan({ clientId: other._id, planId: 'w:other', name: 'Bob', selectedDates: [day('2022-01-02')], fromDate: day('2022-01-02'), toDate: day('2022-01-02'), assignedAt: new Date('2030-01-01') }));
  await WorkoutPlan.insertMany(docs);
};

test('coach Assigned Plans → Workout: 25 a page; the walk equals the unpaged admin read exactly', async (t) => {
  await seedWorkoutPlans();
  const path = `coach/enrollments/${enrollment._id}/workout-plans`;
  const first = await get(`${path}?pageSize=100`, coachUser);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.data.workoutPlans.length, 25, 'oversized clamped to 25');
  assert.equal(first.body.data.hasActivePlan, true);

  const { pages, items, ms } = await walk(path, coachUser, 'workoutPlans');
  t.diagnostic(`coach workout plans walk: 110 plans, ${pages.length} pages, ${ms.toFixed(1)} ms`);
  assertPages(pages, 'workoutPlans', 110);
  const reference = (await listWorkoutPlansForAdmin(String(client._id), { timezone: 'Asia/Kolkata' })).workoutPlans;
  assert.deepEqual(items.map((p) => p.id), reference.map((p) => p.id), 'same order, no repeats or gaps');
  for (const [i, p] of items.entries()) {
    assert.deepEqual(p.shownDays, reference[i].shownDays, `shownDays of ${p.planId}`);
    assert.equal(p.status, reference[i].status);
    assert.deepEqual(p.counts, reference[i].counts);
  }
  assert.ok(items.some((p) => p.shownDays.length > 0 && p.shownDays.length < p.days.length), 'some days were taken by a newer plan');

  assert.equal((await get(`coach/enrollments/${otherEnrollment._id}/workout-plans`, coachUser)).status, 404);
  assert.equal((await get(`${path}?page=3`, client)).status, 403);
  assert.equal((await get(`${path}?page=abc`, coachUser)).status, 400);
});

test('coach Assigned Plans → Workout: hasActivePlan sees an active plan beyond page 1', async () => {
  const docs = [];
  for (let i = 0; i < 30; i += 1) {
    docs.push(workoutPlan({ planId: `a:${i}`, selectedDates: [day('2022-02-01')], fromDate: day('2022-02-01'), toDate: day('2022-02-01'), assignedAt: new Date(Date.UTC(2022, 0, 1, 0, i)), status: i === 0 ? 'active' : 'archived' }));
  }
  await WorkoutPlan.insertMany(docs);
  const res = await get(`coach/enrollments/${enrollment._id}/workout-plans`, coachUser);
  assert.ok(res.body.data.workoutPlans.every((p) => p.status === 'archived'), 'page 1 is all archived');
  assert.equal(res.body.data.hasActivePlan, true);
});

test('member workout plans: active only, 25 a page, latest day first, no legacy ids', async (t) => {
  await seedWorkoutPlans();
  const { pages, items, ms } = await walk('users/me/workout-plans', client, 'workoutPlans');
  t.diagnostic(`member workout plans walk: 94 plans, ${pages.length} pages, ${ms.toFixed(1)} ms`);
  assertPages(pages, 'workoutPlans', 94);
  assert.equal(new Set(items.map((p) => p.id)).size, 94);
  assert.ok(items.every((p) => p.status === 'active' && !('legacy' in p)));
  assert.ok(!items.some((p) => p.planId === 'w:other'));
  for (let i = 1; i < items.length; i += 1) assert.ok(items[i - 1].toDate >= items[i].toDate);
  const reference = new Map((await listWorkoutPlansForAdmin(String(client._id))).workoutPlans.map((p) => [p.id, p.shownDays]));
  for (const p of items) assert.deepEqual(p.shownDays, reference.get(p.id), p.planId);
});

// ─── Coach libraries and the admin workout list ────────────────────────────

test('diet plan library: 1000 plans walk 25 a page; search finds a late match on page 1', async (t) => {
  const docs = [];
  for (let i = 0; i < 1000; i += 1) {
    docs.push(dietPlan({ planId: `lib:${i}`, name: i === 7 ? 'Needle keto' : `Library ${i}`, fromDate: day('2022-01-01'), toDate: day('2022-01-02'), assignedAt: new Date('2022-01-01'), createdBy: coachUser._id, createdAt: new Date(Date.UTC(2022, 0, 1) + i * 60_000) }));
  }
  await DietPlan.insertMany(docs);
  const { pages, items, ms } = await walk('coach/diet-plans?scope=all&pageSize=10', coachUser, 'items');
  t.diagnostic(`diet library walk: 1000 plans, ${pages.length} pages, ${ms.toFixed(1)} ms`);
  assertPages(pages, 'items', 1000);
  assert.equal(new Set(items.map((i) => i.planId)).size, 1000, 'union equals the dataset');
  // The oldest plan is last unsearched (page 40); searched, it is page 1's only row.
  assert.equal(items.findIndex((i) => i.name === 'Needle keto'), 992);
  const searched = await get('coach/diet-plans?scope=all&search=needle', coachUser);
  assert.deepEqual(searched.body.data.items.map((i) => i.name), ['Needle keto']);
  assert.equal(searched.body.data.pagination.total, 1);
  assert.equal((await get('coach/diet-plans?scope=you', otherCoachUser)).body.data.pagination.total, 0, 'YOU stays the token\'s');
});

test('workout plan library: 120 plans walk 25 a page with counts; search before paging', async (t) => {
  const docs = [];
  for (let i = 0; i < 120; i += 1) {
    docs.push(workoutPlan({ planId: `lib:${i % 100}`, name: i === 3 ? 'Needle push' : `Lib ${i}`, selectedDates: [], assignedAt: new Date('2022-01-01'), createdBy: coachUser._id, createdAt: new Date(Date.UTC(2022, 0, 1) + Math.floor(i / 2) * 60_000) }));
  }
  await WorkoutPlan.insertMany(docs);
  const { pages, items, ms } = await walk('coach/workout-plans?scope=you&pageSize=5', coachUser, 'items');
  t.diagnostic(`workout plan library walk: 120 plans, ${pages.length} pages, ${ms.toFixed(1)} ms`);
  assertPages(pages, 'items', 120);
  // planId repeats (lib:0..19 twice) and createdOn ties in pairs - _id keeps every document once.
  assert.equal(items.length, 120);
  assert.equal(new Set(items.map((i) => `${i.planId}|${i.name}`)).size, 120);
  assert.ok(items.every((i) => i.counts.blocks === 1 && i.counts.exercises === 1));
  const searched = await get('coach/workout-plans?scope=you&search=NEEDLE', coachUser);
  assert.deepEqual(searched.body.data.items.map((i) => i.name), ['Needle push']);
  assert.equal((await get('coach/workout-plans?scope=all&pageSize=500', coachUser)).body.data.items.length, 25, 'clamped');
});

test('admin workouts: 25 a page by default, 100 clamped to 25, hasMore, filter before paging; admin only', async (t) => {
  const docs = [];
  for (let i = 0; i < 110; i += 1) {
    docs.push({ name: `Move ${String(i).padStart(3, '0')}`, type: i === 108 ? 'Gym' : 'General', equipment: 'Body Weight', primaryMuscle: 'Legs', level: 2, description: 'x', createdBy: admin._id, updatedBy: admin._id });
  }
  await Workout.insertMany(docs);
  const first = await get('admin/workouts', admin);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.data.workouts.length, 25);
  assert.deepEqual(first.body.data.pagination, { page: 1, pageSize: 25, limit: 25, total: 110, totalPages: 5, hasMore: true });
  const big = await get('admin/workouts?pageSize=100', admin);
  assert.equal(big.status, 200);
  assert.equal(big.body.data.workouts.length, 25, 'clamped to 25');

  const started = performance.now();
  const seen = [];
  for (let page = 1; page <= 5; page += 1) seen.push(...(await get(`admin/workouts?page=${page}`, admin)).body.data.workouts.map((w) => w.name));
  t.diagnostic(`admin workouts walk: 110 rows, 5 pages, ${(performance.now() - started).toFixed(1)} ms`);
  assert.equal(seen.length, 110);
  assert.equal(new Set(seen).size, 110);
  // The one Gym workout sorts on page 5 unfiltered; filtered it is page 1.
  assert.deepEqual((await get('admin/workouts?type=Gym', admin)).body.data.workouts.map((w) => w.name), ['Move 108']);
  assert.equal((await get('admin/workouts', coachUser)).status, 403);
});
