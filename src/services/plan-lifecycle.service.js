import mongoose from 'mongoose';

import DietPlan from '../models/diet-plan.model.js';
import EnrolledClient, { currentEnrollmentOf, enrollmentLifecycle, unlocksPlan } from '../models/enrolled-client.model.js';
import GogetfitPlan from '../models/gogetfit-plan.model.js';
import WorkoutPlan from '../models/workout-plan.model.js';
import { addCalendarDays, businessDayOf, startOfBusinessDay } from '../utils/business-date.js';
import { DEFAULT_USER_TIMEZONE, startOfUserDay, storageDayOf, userToday } from '../utils/user-timezone.js';
import { AppError, ERROR_CODES, conflict, forbidden } from '../utils/errors.js';
import { clientOfCoachEnrollment } from './diet-plan.service.js';
import { timezoneOfUserId } from './user-timezone.service.js';
import { traced } from '../logging/index.js';

/**
 * A member's coaching-plan lifecycle, from their enrollments - the one place
 * the app's plan permissions and the food-log authorization are decided
 * (each enrollment by enrollmentLifecycle: the member's calendar day in their
 * own zone against the plan's stored days, end inclusive).
 *
 * Buying a plan never unlocks anything: only the coach's Start does - the
 * features at once, the official days (duration, weeks, expiry) from the
 * next IST day until its last day.
 */

/** 403 INTAKE_PLAN_NOT_ACTIVE - Intake and Daily Update outside an active plan. */
export const planNotActive = (message = 'Food intake submission is available only during an active coaching plan.') =>
  forbidden(ERROR_CODES.INTAKE_PLAN_NOT_ACTIVE, message);

/**
 * The member's plan permissions at [now], and the enrollment that authorizes
 * them (null without one) - unlocksPlan.
 *
 *  - Several active plans (legacy overlaps): the latest-starting one.
 *  - A scheduled plan the coach has started (first official day tomorrow)
 *    authorizes everything at once; its dates are not moved.
 *  - Not started, completed, stopped and deleted enrollments authorize nothing.
 *
 * [timeZone]: the member's governing zone (req.timezone for the member,
 * timezoneOfUserId for a coach view); Asia/Kolkata when none is passed. A
 * plan then expires at the member's own midnight after its last day.
 */
export const planAccessOf = async (userId, now = new Date(), timeZone = DEFAULT_USER_TIMEZONE) => {
  const docs = await EnrolledClient.find(
    { userId, hasStarted: true, isDeleted: { $ne: true } },
    { planId: 1, coachId: 1, startDate: 1, endDate: 1, startedAt: 1, stoppedAt: 1, hasStarted: 1, isDeleted: 1 },
  )
    .sort({ startDate: -1, _id: -1 })
    .lean();
  const active = docs.find((d) => enrollmentLifecycle(d, now, timeZone) === 'active') ?? null;
  const scheduled = docs.find((d) => enrollmentLifecycle(d, now, timeZone) === 'scheduled') ?? null;
  const current = active ?? scheduled;
  // The enrollment unlocking the plan features now (currentEnrollmentOf).
  const unlocked = currentEnrollmentOf(docs, now, timeZone);
  return {
    enrollment: unlocked,
    access: {
      // The official lifecycle (dates); planActive is the access decision.
      status: active ? 'active' : scheduled ? 'scheduled' : 'none',
      planActive: Boolean(unlocked),
      canSubmitFoodLog: Boolean(unlocked),
      canSetOwnCalorieGoal: !current,
      activeEnrollmentId: unlocked ? String(unlocked._id) : null,
      activePlanId: unlocked?.planId ? String(unlocked.planId) : null,
      // The current (active, else scheduled) plan's days, YYYY-MM-DD as
      // stored (storageDayOf - plan days are never re-read in a member zone).
      planStartDate: current ? storageDayOf(current.startDate) : null,
      planEndDate: current ? storageDayOf(current.endDate) : null,
    },
  };
};

/**
 * GET /users/me/plan-status - the member's whole plan state in one answer,
 * for the app's single shared plan-status cache. Access is planAccessOf's,
 * unchanged (planActive is THE decision); this only adds which lifecycle the
 * member is in and when the answer can next change. Never an authorization
 * check - every protected endpoint still decides for itself.
 *
 * lifecycle, the most relevant of the member's enrollments
 * (enrollmentLifecycle):
 *   active      - an enrollment is in its official days
 *   scheduled   - started, first official day still ahead (planActive is
 *                 true once the coach has pressed Start)
 *   not_started - bought, waiting for the coach's Start (also a renewal
 *                 bought after an earlier plan ended)
 *   completed / stopped - the latest enrollment's end, when nothing above
 *   none        - no enrollment at all
 *
 * hasUpcomingPlan: a next plan is already waiting - one bought and not yet
 * started (awaitingStart), or, during an active plan, one dated to begin
 * after that plan's last day (an admin enrollment dated ahead). The app's
 * plan-ending reminder stays quiet while it is true. A scheduled row that
 * does not begin after the active plan's last day never counts.
 *
 * refreshAt: the instant (ISO) the answer may change by the calendar alone -
 * the member's local midnight starting the day after the current plan's last
 * day (end inclusive), or a scheduled plan's first day when only that unlocks
 * it; null when no date is pending. serverToday / timezone: the member's day
 * and governing zone ([timeZone], Asia/Kolkata by default).
 */
export const planStatusOf = async (userId, now = new Date(), timeZone = DEFAULT_USER_TIMEZONE) => {
  const [{ access }, docs] = await Promise.all([
    planAccessOf(userId, now, timeZone),
    EnrolledClient.find(
      { userId, isDeleted: { $ne: true } },
      { startDate: 1, endDate: 1, startedAt: 1, stoppedAt: 1, hasStarted: 1, isDeleted: 1, enrollDate: 1 },
    )
      .sort({ enrollDate: -1, _id: -1 })
      .lean(),
  ]);
  const lifecycles = docs.map((d) => enrollmentLifecycle(d, now, timeZone));
  const awaitingStart = lifecycles.includes('not_started');
  const activeEnd = access.status === 'active' ? access.planEndDate : null;
  const hasUpcomingPlan =
    awaitingStart ||
    (activeEnd !== null && docs.some((d, i) => lifecycles[i] === 'scheduled' && storageDayOf(d.startDate) > activeEnd));
  let lifecycle = 'none';
  if (access.status !== 'none') lifecycle = access.status;
  else if (awaitingStart) lifecycle = 'not_started';
  else if (docs.length) lifecycle = lifecycles.find((l) => l === 'completed' || l === 'stopped') ?? lifecycles[0];

  let refreshAt = null;
  if (access.planEndDate && (access.planActive || access.status === 'active')) {
    refreshAt = startOfUserDay(addCalendarDays(access.planEndDate, 1), timeZone).toISOString();
  } else if (access.status === 'scheduled' && access.planStartDate) {
    refreshAt = startOfUserDay(access.planStartDate, timeZone).toISOString();
  }

  return {
    ...access,
    lifecycle,
    hasEnrollment: docs.length > 0,
    awaitingStart,
    hasUpcomingPlan,
    serverToday: userToday(now, timeZone),
    timezone: timeZone,
    refreshAt,
  };
};

/**
 * The member's enrollments the coach has not started (bought, waiting).
 * Their diet and workout plans - assigned ahead, as Start requires - are
 * never the member's plan of the day: a plan bought during another, or
 * after it, shows nothing until its Start.
 */
export const unstartedEnrollmentIds = (userId) =>
  EnrolledClient.distinct('_id', { userId, hasStarted: { $ne: true } });

/**
 * The enrollments whose diet and workout plans the member does not see on
 * [day] (YYYY-MM-DD): the unstarted ones, and a stopped one from the day it
 * was stopped on - its plans stay stored, and its earlier days readable. The
 * stop day is the member's own day of the stop instant ([timeZone]).
 */
export const hiddenEnrollmentIdsOn = async (userId, day, timeZone = DEFAULT_USER_TIMEZONE) => {
  const docs = await EnrolledClient.find(
    { userId, $or: [{ hasStarted: { $ne: true } }, { stoppedAt: { $ne: null } }] },
    { hasStarted: 1, stoppedAt: 1 },
  ).lean();
  return docs.filter((d) => !d.hasStarted || userToday(d.stoppedAt, timeZone) <= day).map((d) => d._id);
};

/** The enrollment authorizing the plan features now; 403 without one. */
export const requireActivePlan = async (userId, now = new Date(), timeZone = DEFAULT_USER_TIMEZONE) => {
  const { enrollment } = await planAccessOf(userId, now, timeZone);
  if (!enrollment) throw planNotActive();
  return enrollment;
};

/**
 * One document per member (planstartlocks, _id = the member's user id) that
 * every plan start writes inside its transaction - nothing else reads it.
 * Two transactions starting plans for one member both write it, so MongoDB
 * lets only one commit: the other gets a WriteConflict (a transient error)
 * and withTransaction re-runs it from the start, now reading what the first
 * committed - and refusing. Members never block each other.
 */
const PlanStartLock =
  mongoose.models.PlanStartLock ??
  mongoose.model(
    'PlanStartLock',
    new mongoose.Schema({ _id: mongoose.Schema.Types.ObjectId, seq: { type: Number, default: 0 } }, { versionKey: false, collection: 'planstartlocks' }),
  );

/**
 * Creates the member's lock document if missing. Call BEFORE the
 * transaction: created inside it, two first-ever starts could both insert
 * (a duplicate key is not a retryable conflict). Concurrent creators race
 * harmlessly - the loser's duplicate key means it exists.
 */
export const ensureMemberLock = async (userId) => {
  try {
    await PlanStartLock.updateOne({ _id: userId }, { $setOnInsert: { seq: 0 } }, { upsert: true });
  } catch (error) {
    if (error?.code !== 11000) throw error;
  }
};

/** Takes the member's lock in [session] (after ensureMemberLock). */
export const lockMemberPlans = async (userId, session) => {
  const { matchedCount } = await PlanStartLock.updateOne({ _id: userId }, { $inc: { seq: 1 } }, { session });
  // Never proceed unlocked: a missing lock document would let two starts pass.
  if (matchedCount !== 1) throw new Error(`Plan start lock missing for member ${userId}`);
};

/** The coach-facing title and message of a refused Start of a queued plan. */
export const PLAN_QUEUED_TITLE = 'Plan is Queued';
export const PLAN_QUEUED_MESSAGE = 'This client is currently on an active plan. The queued plan can be started once the current plan expires.';

/**
 * 409 PLAN_QUEUED - another plan of the member has not expired yet, so the
 * plan being started is queued behind it (plan-queue.service.js).
 */
export const planQueued = (live) =>
  new AppError(409, ERROR_CODES.PLAN_QUEUED, PLAN_QUEUED_MESSAGE, {
    title: PLAN_QUEUED_TITLE,
    currentPlanEndDate: live?.endDate ? businessDayOf(live.endDate) : null,
  });

/**
 * The member's started plan that has not expired yet (active, or started
 * with its first day ahead) other than [exceptId], or null. One rule for
 * every Start: a member has at most one such plan.
 */
const livePlanOf = async (userId, exceptId, now, session, timeZone = DEFAULT_USER_TIMEZONE) => {
  const docs = await EnrolledClient.find(
    { userId, _id: { $ne: exceptId }, hasStarted: true, isDeleted: { $ne: true } },
    { startDate: 1, endDate: 1, startedAt: 1, stoppedAt: 1, hasStarted: 1, isDeleted: 1 },
  )
    .session(session)
    .lean();
  return docs.find((d) => ['active', 'scheduled'].includes(enrollmentLifecycle(d, now, timeZone))) ?? null;
};

/**
 * Coach Start: the signed-in coach starts one of their own enrollments.
 *
 *  - Ownership from the token and the enrollment (clientOfCoachEnrollment).
 *  - Ready: an active diet plan AND an active workout plan assigned to this
 *    enrollment - every coaching plan includes both (agreed 2026-11-18; the
 *    plans data has no per-plan component list or "ready" state).
 *  - Duration: the plan's durationWeeks from the Plans database.
 *  - Dates: first day = tomorrow (IST, businessDayOf - wherever the coach or
 *    the member are); last day = first + weeks x 7 - 1. Unchanged by user
 *    timezones (docs/timezone.md).
 *  - One plan at a time: refused (409 PLAN_QUEUED) while any other
 *    started plan of the member has not expired - including on its last day,
 *    until the member's own midnight after it. Nothing is queued or started
 *    later by itself.
 *  - The check and the write run in one transaction under the member's lock
 *    (lockMemberPlans), so two Starts for one member never both succeed, and
 *    a refused Start writes nothing.
 */
const startPlanForCoachImpl = async (coachUserId, enrollmentId, { now = new Date() } = {}) => {
  const clientId = await clientOfCoachEnrollment(coachUserId, enrollmentId);
  const enrollment = await EnrolledClient.findById(enrollmentId, { planId: 1, hasStarted: 1, stoppedAt: 1 }).lean();
  if (enrollment.stoppedAt) throw planStopped();
  if (enrollment.hasStarted) throw conflict(ERROR_CODES.PLAN_ALREADY_STARTED, 'This plan has already been started');

  // Lifecycle reads (the live-plan check, the answer) are the member's day.
  const timeZone = await timezoneOfUserId(clientId, now);
  // A queued plan is refused as queued before anything else is checked, so
  // the coach always sees "Plan is Queued" for it - not, say, a missing diet
  // plan. Re-checked inside the transaction below, under the member's lock.
  const liveNow = await livePlanOf(clientId, enrollment._id, now, null, timeZone);
  if (liveNow) throw planQueued(liveNow);

  const [hasDiet, hasWorkout, plan] = await Promise.all([
    DietPlan.exists({ enrollmentId, status: 'active' }),
    WorkoutPlan.exists({ enrollmentId, status: 'active' }),
    GogetfitPlan.findById(enrollment.planId, { durationWeeks: 1 }).lean(),
  ]);
  const missing = [!hasDiet && 'diet plan', !hasWorkout && 'workout plan'].filter(Boolean);
  if (missing.length) {
    throw conflict(ERROR_CODES.PLAN_NOT_READY, `Assign the client's ${missing.join(' and ')} before starting the plan`);
  }
  const weeks = plan?.durationWeeks;
  if (!Number.isInteger(weeks) || weeks <= 0) {
    throw conflict(ERROR_CODES.PLAN_DURATION_MISSING, 'This plan has no duration set - contact the admin');
  }

  const firstDay = addCalendarDays(businessDayOf(now), 1);
  const lastDay = addCalendarDays(firstDay, weeks * 7 - 1);

  await ensureMemberLock(clientId);
  const session = await mongoose.startSession();
  let started;
  try {
    await session.withTransaction(async () => {
      await lockMemberPlans(clientId, session);
      const live = await livePlanOf(clientId, enrollment._id, now, session, timeZone);
      if (live) throw planQueued(live);
      // Only an unstarted, live enrollment: a second Start of it finds none.
      started = await EnrolledClient.findOneAndUpdate(
        { _id: enrollment._id, hasStarted: { $ne: true }, stoppedAt: null, isDeleted: { $ne: true } },
        {
          $set: {
            hasStarted: true,
            startDate: startOfBusinessDay(firstDay),
            endDate: startOfBusinessDay(lastDay),
            startedAt: now,
            updatedBy: coachUserId,
          },
        },
        { new: true, session },
      ).lean();
      if (!started) throw conflict(ERROR_CODES.PLAN_ALREADY_STARTED, 'This plan has already been started');
    });
  } finally {
    await session.endSession();
  }

  return {
    enrollmentId: String(started._id),
    lifecycle: enrollmentLifecycle(started, now, timeZone),
    durationWeeks: weeks,
    startedAt: started.startedAt.toISOString(),
    startDate: started.startDate.toISOString(),
    endDate: started.endDate.toISOString(),
    planStartDate: firstDay,
    planEndDate: lastDay,
  };
};

/** 409 PLAN_STOPPED - a stopped enrollment is over for good. */
const planStopped = () =>
  conflict(ERROR_CODES.PLAN_STOPPED, 'This plan was stopped and can never be started, resumed or stopped again');

/**
 * Coach Stop: the signed-in coach permanently ends one of their own
 * enrollments - the client's running plan - before its last day.
 *
 *  - Ownership from the token and the enrollment (clientOfCoachEnrollment).
 *  - Only a plan that unlocks the client's features now (unlocksPlan: active,
 *    or started by the coach with Day 1 tomorrow). Bought-not-started, dated
 *    ahead without a Start, and expired plans: 409 PLAN_NOT_ACTIVE. Already
 *    stopped: 409 PLAN_STOPPED.
 *  - Writes stoppedAt / stoppedBy only. The original dates, purchase and
 *    payment stay as they are; nothing else of the member's is touched, and
 *    no other plan is started (the coach starts the next one, if any).
 *  - Final: enrollmentLifecycle reads it 'stopped' from then on, so it never
 *    authorizes anything again, Start refuses it, and nothing clears it.
 *  - Under the member's lock in one transaction, like Start: a Stop and a
 *    Start (or two Stops) for one member run one after the other, and the
 *    second sees what the first committed.
 */
const stopPlanForCoachImpl = async (coachUserId, enrollmentId, { now = new Date() } = {}) => {
  const clientId = await clientOfCoachEnrollment(coachUserId, enrollmentId);
  const timeZone = await timezoneOfUserId(clientId, now);
  await ensureMemberLock(clientId);
  const session = await mongoose.startSession();
  let stopped;
  try {
    await session.withTransaction(async () => {
      await lockMemberPlans(clientId, session);
      const doc = await EnrolledClient.findById(enrollmentId).session(session).lean();
      if (doc?.stoppedAt) throw planStopped();
      if (!unlocksPlan(doc, now, timeZone)) {
        throw conflict(ERROR_CODES.PLAN_NOT_ACTIVE, "Only the client's currently active plan can be stopped");
      }
      stopped = await EnrolledClient.findOneAndUpdate(
        { _id: doc._id, stoppedAt: null, isDeleted: { $ne: true } },
        { $set: { stoppedAt: now, stoppedBy: coachUserId, updatedBy: coachUserId } },
        { new: true, session },
      ).lean();
      if (!stopped) throw planStopped();
    });
  } finally {
    await session.endSession();
  }

  return {
    enrollmentId: String(stopped._id),
    lifecycle: enrollmentLifecycle(stopped, now, timeZone),
    status: 'stopped',
    stoppedAt: stopped.stoppedAt.toISOString(),
    stoppedBy: String(stopped.stoppedBy),
    startedAt: stopped.startedAt ? stopped.startedAt.toISOString() : null,
    // The original scheduled days, unchanged by the stop.
    startDate: stopped.startDate ? stopped.startDate.toISOString() : null,
    endDate: stopped.endDate ? stopped.endDate.toISOString() : null,
    planStartDate: stopped.startDate ? businessDayOf(stopped.startDate) : null,
    planEndDate: stopped.endDate ? businessDayOf(stopped.endDate) : null,
  };
};

// Execution logging: start / completion / failure of these operations, tied to the request.
export const startPlanForCoach = traced('planLifecycle.startPlanForCoach', startPlanForCoachImpl, { event: 'PLAN_START', describe: (coachUserId, enrollmentId) => ({ coachUserId: String(coachUserId), enrollmentId: String(enrollmentId) }) });
export const stopPlanForCoach = traced('planLifecycle.stopPlanForCoach', stopPlanForCoachImpl, { event: 'PLAN_STOP', describe: (coachUserId, enrollmentId) => ({ coachUserId: String(coachUserId), enrollmentId: String(enrollmentId) }) });

export default { planAccessOf, requireActivePlan, startPlanForCoach, stopPlanForCoach, planNotActive, ensureMemberLock, lockMemberPlans };
