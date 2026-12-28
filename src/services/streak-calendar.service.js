import DailyUpdate from '../models/daily-update.model.js';
import EnrolledClient, { enrollmentLifecycle } from '../models/enrolled-client.model.js';
import { addCalendarDays } from '../utils/business-date.js';
import { storageDayOf, userToday } from '../utils/user-timezone.js';
import { timezoneOfUserId } from './user-timezone.service.js';

/**
 * Streak Calendar: each plan the member has run (or has scheduled), with its
 * real days and the days a Daily Update was saved for it - read-only, from
 * the enrollments and Daily Update records, nothing stored or changed.
 *
 * A plan's days are its first day through its actual last day: the
 * scheduled end, or the day the coach stopped it. A day counts as completed
 * only when a Daily Update record exists for it, inside those days, and
 * belongs to that plan's enrollment (older records without one count by date
 * alone - plans never overlap). Days between two plans belong to neither.
 *
 * Streaks here are consecutive days. The Home "Streak" (rewards.service) is
 * a different, cumulative count and is not touched.
 */

/** Lifecycles that have real plan days; unstarted and deleted plans have none. */
const WITH_DAYS = new Set(['active', 'scheduled', 'completed', 'stopped']);

/** Whole days from [a] to [b] (yyyy-mm-dd), inclusive. */
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000) + 1;

/**
 * Consecutive-day streaks over one plan's completed days ([done], sorted).
 * current: the run ending at the plan's last countable day - for a running
 * plan today, or yesterday while today's update is still open (an unfinished
 * today never breaks it); for an ended plan its last day.
 */
export const streaksOf = (done, { startDate, endDate, today }) => {
  const set = new Set(done);
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const day of done) {
    run = prev && addCalendarDays(prev, 1) === day ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = day;
  }
  let current = 0;
  if (today >= startDate) {
    let day = today > endDate ? endDate : today;
    if (day === today && !set.has(day)) day = addCalendarDays(day, -1);
    while (day >= startDate && set.has(day)) {
      current += 1;
      day = addCalendarDays(day, -1);
    }
  }
  return { currentStreak: current, longestStreak: longest };
};

/**
 * One plan as the calendar shows it. Plan days as stored (storageDayOf);
 * the lifecycle and the stop day on the member's own calendar ([timeZone]).
 */
const planView = (enrollment, updates, today, now, timeZone) => {
  const lifecycle = enrollmentLifecycle(enrollment, now, timeZone);
  const startDate = storageDayOf(enrollment.startDate);
  const scheduledEnd = storageDayOf(enrollment.endDate);
  const stopDay = enrollment.stoppedAt ? userToday(enrollment.stoppedAt, timeZone) : null;
  // A plan stopped early ends on the stop day (never before its first day).
  const endDate = stopDay && stopDay < scheduledEnd ? (stopDay < startDate ? startDate : stopDay) : scheduledEnd;
  const id = String(enrollment._id);
  const done = updates
    .filter((u) => u.date >= startDate && u.date <= endDate && u.date <= today)
    .filter((u) => !u.enrollmentId || String(u.enrollmentId) === id)
    .map((u) => u.date)
    .sort();
  return {
    enrollmentId: id,
    planName: enrollment.planId?.name ?? null,
    status: lifecycle,
    startDate,
    endDate,
    scheduledEndDate: scheduledEnd,
    totalDays: daysBetween(startDate, endDate),
    completedDates: done,
    totalCompleted: done.length,
    ...streaksOf(done, { startDate, endDate, today }),
  };
};

/**
 * GET /api/users/me/streak-calendar: the member's plans with days, newest
 * first. `currentEnrollmentId` is the plan the calendar opens on - the
 * running one, else the next scheduled one, else the most recent ended one.
 * `today` / `timezone`: the member's calendar day and governing zone
 * ([timezone] from the request, else looked up). A read: no day-key floor.
 */
export const getStreakCalendar = async (userId, { now = new Date(), timezone } = {}) => {
  const tz = timezone ?? (await timezoneOfUserId(userId, now));
  const today = userToday(now, tz);
  const enrollments = (
    await EnrolledClient.find({ userId, isDeleted: { $ne: true }, startDate: { $ne: null }, endDate: { $ne: null } })
      .sort({ startDate: -1, _id: -1 })
      .populate({ path: 'planId', select: 'name' })
      .lean()
  ).filter((e) => WITH_DAYS.has(enrollmentLifecycle(e, now, tz)));

  // Only the days a plan can count: from the earliest plan's first day to
  // today (served by the unique { clientId, date } index). Days outside every
  // plan never reach planView, so this changes no answer - it only stops the
  // read from growing with Daily Updates no plan can use.
  const firstDay = enrollments.reduce((min, e) => {
    const day = storageDayOf(e.startDate);
    return min === null || day < min ? day : min;
  }, null);
  const updates = enrollments.length
    ? await DailyUpdate.find({ clientId: userId, date: { $gte: firstDay, $lte: today } }, { date: 1, enrollmentId: 1 }).lean()
    : [];
  const plans = enrollments.map((e) => planView(e, updates, today, now, tz));
  const current =
    plans.find((p) => p.status === 'active') ??
    [...plans].reverse().find((p) => p.status === 'scheduled') ??
    plans[0] ??
    null;
  return {
    timezone: tz,
    today,
    currentEnrollmentId: current?.enrollmentId ?? null,
    plans,
  };
};

export default { getStreakCalendar, streaksOf };
