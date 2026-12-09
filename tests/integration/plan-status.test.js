import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import EnrolledClient from '../../src/models/enrolled-client.model.js';
import User from '../../src/models/user.model.js';
import { planStatusOf } from '../../src/services/plan-lifecycle.service.js';
import { addCalendarDays, businessDayOf, startOfBusinessDay } from '../../src/utils/business-date.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * GET /api/users/me/plan-status (planStatusOf): the member's whole plan state
 * in one answer - access is planAccessOf's, plus the lifecycle and the
 * instant the answer may next change by the calendar (refreshAt).
 */
let server;
let member;
let other;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
let seq = 0;
const seedUser = (name) => {
  seq += 1;
  const phone = `9188500${String(seq).padStart(5, '0')}`;
  return User.create({ phone: { raw: phone, normalized: phone }, profile: { name }, roles: ['user', 'client'], status: 'active' });
};
const ist = (iso) => new Date(`${iso}+05:30`);
const day = (d) => startOfBusinessDay(d); // the instant an IST day begins, as stored
const enroll = (user, extra = {}) =>
  EnrolledClient.create({
    userId: user._id,
    planId: new mongoose.Types.ObjectId(),
    enrollDate: new Date('2026-11-01'),
    hasStarted: false,
    ...extra,
  });
/** A plan the coach started on [click]: official days from the next IST day for [weeks]. */
const startedPlan = (user, click, weeks = 4, extra = {}) => {
  const first = addCalendarDays(businessDayOf(click), 1);
  return enroll(user, {
    hasStarted: true,
    startedAt: click,
    startDate: day(first),
    endDate: day(addCalendarDays(first, weeks * 7 - 1)),
    ...extra,
  });
};
const getStatus = async (user) => {
  const res = await server.request('GET', '/api/users/me/plan-status', { token: tokenFor(user) });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  return res.body.data.planStatus;
};

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  member = await seedUser('Chethan');
  other = await seedUser('Siri');
});

after(async () => {
  await server.close();
  await disconnectTestDb();
});

test('401 without a token', async () => {
  const res = await server.request('GET', '/api/users/me/plan-status');
  assert.equal(res.status, 401);
});

test('no enrollment: none, nothing unlocked, own calorie goal allowed', async () => {
  const s = await getStatus(member);
  assert.equal(s.planActive, false);
  assert.equal(s.status, 'none');
  assert.equal(s.lifecycle, 'none');
  assert.equal(s.hasEnrollment, false);
  assert.equal(s.awaitingStart, false);
  assert.equal(s.canSubmitFoodLog, false);
  assert.equal(s.canSetOwnCalorieGoal, true);
  assert.equal(s.activeEnrollmentId, null);
  assert.equal(s.planStartDate, null);
  assert.equal(s.planEndDate, null);
  assert.equal(s.refreshAt, null);
  assert.equal(s.serverToday, businessDayOf(new Date()));
  assert.equal(typeof s.timezone, 'string');
});

test('bought, not started: not_started and awaiting the coach, no access', async () => {
  await enroll(member);
  const s = await getStatus(member);
  assert.equal(s.lifecycle, 'not_started');
  assert.equal(s.awaitingStart, true);
  assert.equal(s.hasEnrollment, true);
  assert.equal(s.planActive, false);
  assert.equal(s.canSubmitFoodLog, false);
  assert.equal(s.status, 'none');
  assert.equal(s.refreshAt, null);
});

test('coach pressed Start today: scheduled, unlocked at once, refreshAt the day after the last day', async () => {
  const click = new Date(Date.now() - 60_000);
  const doc = await startedPlan(member, click, 4);
  const s = await getStatus(member);
  const first = addCalendarDays(businessDayOf(click), 1);
  const last = addCalendarDays(first, 27);
  assert.equal(s.lifecycle, 'scheduled');
  assert.equal(s.status, 'scheduled');
  assert.equal(s.planActive, true);
  assert.equal(s.canSubmitFoodLog, true);
  assert.equal(s.canSetOwnCalorieGoal, false);
  assert.equal(s.awaitingStart, false);
  assert.equal(s.activeEnrollmentId, String(doc._id));
  assert.equal(s.activePlanId, String(doc.planId));
  assert.equal(s.planStartDate, first);
  assert.equal(s.planEndDate, last);
  assert.equal(s.refreshAt, day(addCalendarDays(last, 1)).toISOString());
});

test('admin-dated ahead without a coach Start: scheduled but locked until its first day', async () => {
  const now = ist('2026-11-20T10:00:00');
  await enroll(member, { hasStarted: true, startDate: day('2026-11-25'), endDate: day('2026-12-22') });
  const s = await planStatusOf(member._id, now);
  assert.equal(s.lifecycle, 'scheduled');
  assert.equal(s.status, 'scheduled');
  assert.equal(s.planActive, false);
  assert.equal(s.canSubmitFoodLog, false);
  assert.equal(s.canSetOwnCalorieGoal, false);
  assert.equal(s.activeEnrollmentId, null);
  assert.equal(s.planStartDate, '2026-11-25');
  assert.equal(s.refreshAt, day('2026-11-25').toISOString());
  assert.equal(s.serverToday, '2026-11-20');
});

test('in its official days: active over HTTP', async () => {
  const today = businessDayOf(new Date());
  const doc = await enroll(member, {
    hasStarted: true,
    startedAt: day(addCalendarDays(today, -11)),
    startDate: day(addCalendarDays(today, -10)),
    endDate: day(addCalendarDays(today, 17)),
  });
  const s = await getStatus(member);
  assert.equal(s.lifecycle, 'active');
  assert.equal(s.status, 'active');
  assert.equal(s.planActive, true);
  assert.equal(s.activeEnrollmentId, String(doc._id));
  assert.equal(s.planEndDate, addCalendarDays(today, 17));
  assert.equal(s.refreshAt, day(addCalendarDays(today, 18)).toISOString());
});

test('the last day is inclusive: 23:59 IST on the end day active, 00:00 IST the next day completed', async () => {
  await startedPlan(member, ist('2026-10-31T15:00:00'), 4); // 2026-11-01 .. 2026-11-28
  const lastMinute = await planStatusOf(member._id, ist('2026-11-28T23:59:59'));
  assert.equal(lastMinute.lifecycle, 'active');
  assert.equal(lastMinute.planActive, true);
  assert.equal(lastMinute.planEndDate, '2026-11-28');
  assert.equal(lastMinute.refreshAt, ist('2026-11-29T00:00:00').toISOString());

  const nextDay = await planStatusOf(member._id, ist('2026-11-29T00:00:00'));
  assert.equal(nextDay.lifecycle, 'completed');
  assert.equal(nextDay.planActive, false);
  assert.equal(nextDay.canSubmitFoodLog, false);
  assert.equal(nextDay.canSetOwnCalorieGoal, true);
  assert.equal(nextDay.refreshAt, null);
  assert.equal(nextDay.hasEnrollment, true);
});

test('completed: nothing unlocked, no pending date', async () => {
  const today = businessDayOf(new Date());
  await enroll(member, {
    hasStarted: true,
    startedAt: day(addCalendarDays(today, -41)),
    startDate: day(addCalendarDays(today, -40)),
    endDate: day(addCalendarDays(today, -13)),
  });
  const s = await getStatus(member);
  assert.equal(s.lifecycle, 'completed');
  assert.equal(s.planActive, false);
  assert.equal(s.status, 'none');
  assert.equal(s.awaitingStart, false);
  assert.equal(s.refreshAt, null);
});

test('stopped: final, nothing unlocked even inside its dates', async () => {
  const now = ist('2026-11-20T10:00:00');
  await startedPlan(member, ist('2026-11-10T15:00:00'), 4, { stoppedAt: ist('2026-11-18T12:00:00') });
  const s = await planStatusOf(member._id, now);
  assert.equal(s.lifecycle, 'stopped');
  assert.equal(s.planActive, false);
  assert.equal(s.canSubmitFoodLog, false);
  assert.equal(s.refreshAt, null);
});

test('renewal: completed plan plus a new purchase is not_started, the old record untouched', async () => {
  const now = ist('2026-12-10T10:00:00');
  const old = await startedPlan(member, ist('2026-10-31T15:00:00'), 4, { enrollDate: new Date('2026-10-30') });
  const before = await EnrolledClient.findById(old._id).lean();
  await enroll(member, { enrollDate: new Date('2026-12-05') });
  const s = await planStatusOf(member._id, now);
  assert.equal(s.lifecycle, 'not_started');
  assert.equal(s.awaitingStart, true);
  assert.equal(s.planActive, false);
  assert.equal(s.hasEnrollment, true);
  assert.equal(s.refreshAt, null);
  assert.deepEqual(await EnrolledClient.findById(old._id).lean(), before);
});

// The plan-ending reminder (app): quiet while a next plan already waits.
// Active plan 2026-11-01 .. 2026-11-28; today 2026-11-24, its last week.
const lastWeek = ist('2026-11-24T10:00:00');
const activePlan = (user) => startedPlan(user, ist('2026-10-31T15:00:00'), 4);

test('active plan, nothing next: hasUpcomingPlan false (the reminder is due)', async () => {
  await activePlan(member);
  const s = await planStatusOf(member._id, lastWeek);
  assert.equal(s.lifecycle, 'active');
  assert.equal(s.awaitingStart, false);
  assert.equal(s.hasUpcomingPlan, false);
});

test('active plan plus a bought renewal: still active, awaitingStart and hasUpcomingPlan', async () => {
  const current = await activePlan(member);
  await enroll(member, { enrollDate: ist('2026-11-23T12:00:00') });
  const s = await planStatusOf(member._id, lastWeek);
  assert.equal(s.lifecycle, 'active');
  assert.equal(s.planActive, true);
  assert.equal(s.activeEnrollmentId, String(current._id));
  assert.equal(s.planEndDate, '2026-11-28');
  assert.equal(s.awaitingStart, true);
  assert.equal(s.hasUpcomingPlan, true);
});

test('active plan plus an admin enrollment dated after its last day: hasUpcomingPlan, awaitingStart untouched', async () => {
  const current = await activePlan(member);
  await enroll(member, { hasStarted: true, startDate: day('2026-11-29'), endDate: day('2026-12-26') });
  const s = await planStatusOf(member._id, lastWeek);
  assert.equal(s.lifecycle, 'active');
  assert.equal(s.activeEnrollmentId, String(current._id));
  assert.equal(s.planEndDate, '2026-11-28');
  assert.equal(s.awaitingStart, false);
  assert.equal(s.hasUpcomingPlan, true);
});

test('a deleted next plan (bought or dated ahead) never counts as upcoming', async () => {
  await activePlan(member);
  await enroll(member, { isDeleted: true });
  await enroll(member, { hasStarted: true, startDate: day('2026-11-29'), endDate: day('2026-12-26'), isDeleted: true });
  const s = await planStatusOf(member._id, lastWeek);
  assert.equal(s.awaitingStart, false);
  assert.equal(s.hasUpcomingPlan, false);
});

test('a scheduled row starting on or before the active plan\'s last day is not a next plan', async () => {
  await activePlan(member);
  // Legacy overlap (the admin guard refuses these today).
  await enroll(member, { hasStarted: true, startDate: day('2026-11-28'), endDate: day('2026-12-25') });
  const s = await planStatusOf(member._id, lastWeek);
  assert.equal(s.lifecycle, 'active');
  assert.equal(s.hasUpcomingPlan, false);
});

test("another member's next plan never counts", async () => {
  await activePlan(member);
  await enroll(other);
  const s = await planStatusOf(member._id, lastWeek);
  assert.equal(s.hasUpcomingPlan, false);
});

test('a deleted enrollment is ignored', async () => {
  const today = businessDayOf(new Date());
  await enroll(member, {
    hasStarted: true,
    startedAt: day(addCalendarDays(today, -2)),
    startDate: day(addCalendarDays(today, -1)),
    endDate: day(addCalendarDays(today, 20)),
    isDeleted: true,
  });
  const s = await getStatus(member);
  assert.equal(s.lifecycle, 'none');
  assert.equal(s.planActive, false);
  assert.equal(s.hasEnrollment, false);
});

test("another member's enrollment never leaks", async () => {
  const today = businessDayOf(new Date());
  await enroll(other, {
    hasStarted: true,
    startedAt: day(addCalendarDays(today, -2)),
    startDate: day(addCalendarDays(today, -1)),
    endDate: day(addCalendarDays(today, 20)),
  });
  await enroll(other);
  const mine = await getStatus(member);
  assert.equal(mine.lifecycle, 'none');
  assert.equal(mine.planActive, false);
  assert.equal(mine.hasEnrollment, false);
  assert.equal(mine.awaitingStart, false);
  const theirs = await getStatus(other);
  assert.equal(theirs.lifecycle, 'active');
  assert.equal(theirs.planActive, true);
});
