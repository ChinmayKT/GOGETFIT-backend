import mongoose from 'mongoose';

import env from '../config/env.js';
import { WEEKLY_MEASUREMENT_KEYS } from '../constants/weekly-update-definition.js';
import Coach from '../models/coach.model.js';
import DailyUpdate from '../models/daily-update.model.js';
import EnrolledClient from '../models/enrolled-client.model.js';
import WeeklyUpdate from '../models/weekly-update.model.js';
import { businessDayOf } from '../utils/business-date.js';
import { ERROR_CODES, notFound } from '../utils/errors.js';
import { roundTo } from '../utils/round.js';

/**
 * Graph Stats (Journey module 9): a member's COMPLETE history, oldest first,
 * as chart points - one per saved Daily Update / submitted Weekly Update, up
 * to today (Asia/Kolkata). Read-only; the member is always the token's user.
 *
 * Every value is the one persisted with that record when it was saved -
 * nothing is rebuilt from today's diet plan or recalculated here, and a value
 * that was never saved stays null (never 0).
 *
 * Weekly points carry the update's measurements and its saved profile
 * snapshot (gender, age, height); the app derives body composition from them
 * with the same shared formulas its Weekly Report uses, so the two never
 * disagree.
 */

// ponytail: one response holds the whole history (a few hundred bytes a day,
// ~365 points a year, served from the client/date indexes). Add cursor pages
// (and `hasMore`) if a member's history ever reaches tens of thousands.
const meta = (points) => ({ count: points.length, hasMore: false });

const DAILY_FIELDS = { _id: 0, date: 1, activity: 1, 'calorieIn.consumed': 1, calorieOut: 1, 'energyBalance.kcal': 1 };

const toDailyPoint = (doc) => {
  const consumed = doc.calorieIn?.consumed;
  const out = doc.calorieOut ?? {};
  return {
    date: doc.date,
    weightKg: doc.activity?.weightKg ?? null,
    workoutMinutes: doc.activity?.workoutMinutes ?? null,
    steps: doc.activity?.steps ?? null,
    // Whole kcal, as Daily Update History shows; grams to one decimal.
    calorieIn: consumed ? Math.round(consumed.calories) : null,
    protein: consumed ? roundTo(consumed.protein, 1) : null,
    carbs: consumed ? roundTo(consumed.carbs, 1) : null,
    fats: consumed ? roundTo(consumed.fat, 1) : null,
    calorieOut: out.total ?? null,
    bmr: out.bmr ?? null,
    tef: out.tef ?? null,
    eat: out.eat ?? null,
    neat: out.neat ?? null,
    energyBalance: doc.energyBalance?.kcal ?? null,
  };
};

/** GET /users/me/graph-stats/daily - every saved Daily Update, oldest first. */
export const getDailyGraphStats = async (userId, { now = new Date() } = {}) => {
  const today = businessDayOf(now);
  // Index dailyupdate_client_day { clientId, date } serves filter and sort.
  const docs = await DailyUpdate.find({ clientId: userId, date: { $lte: today } }, DAILY_FIELDS).sort({ date: 1 }).lean();
  const points = docs.map(toDailyPoint);
  return { timezone: env.businessTimezone, today, points, meta: meta(points) };
};

const WEEKLY_FIELDS = {
  reportDate: 1,
  submittedAt: 1,
  weekNumber: 1,
  profileSnapshot: 1,
  ...Object.fromEntries(WEEKLY_MEASUREMENT_KEYS.map((key) => [`measurements.${key}`, 1])),
};

const toWeeklyPoint = (doc) => ({
  weeklyUpdateId: String(doc._id),
  date: doc.reportDate,
  submittedAt: doc.submittedAt ? new Date(doc.submittedAt).toISOString() : null,
  weekNumber: doc.weekNumber ?? null,
  gender: doc.profileSnapshot?.gender ?? null,
  age: doc.profileSnapshot?.age ?? null,
  heightCm: doc.profileSnapshot?.heightCm ?? null,
  measurements: Object.fromEntries(WEEKLY_MEASUREMENT_KEYS.map((key) => [key, doc.measurements?.[key] ?? null])),
});

/**
 * GET /users/me/graph-stats/weekly - every submitted Weekly Update, oldest
 * first. [enrollmentIds] (coach reads only) keeps just those cycles.
 */
export const getWeeklyGraphStats = async (userId, { now = new Date(), enrollmentIds } = {}) => {
  const today = businessDayOf(now);
  // Index weekly_update_client_history { clientId, status, reportDate } serves
  // it; several updates may share a day (while testing), so _id breaks ties.
  const docs = await WeeklyUpdate.find(
    {
      clientId: userId,
      status: 'submitted',
      reportDate: { $lte: today },
      ...(enrollmentIds ? { enrollmentId: { $in: enrollmentIds } } : {}),
    },
    WEEKLY_FIELDS,
  )
    .sort({ reportDate: 1, _id: 1 })
    .lean();
  const points = docs.map(toWeeklyPoint);
  return { points, meta: meta(points) };
};

/**
 * The member's enrollments with the signed-in coach (the token's - never one
 * from the request), not deleted; 404 when there are none or the id is
 * malformed. The same check as the coach's Weekly Update / Body Metrics
 * History reads.
 */
const clientEnrollmentsOfCoach = async (coachUserId, clientUserId) => {
  const coach = await Coach.findOne({ userId: coachUserId }, { _id: 1 }).lean();
  if (!coach) throw notFound(ERROR_CODES.COACH_NOT_FOUND, 'You do not have a coach profile');
  const notFoundError = notFound(ERROR_CODES.ENROLLED_CLIENT_NOT_FOUND, 'This member is not one of your clients');
  if (!mongoose.isValidObjectId(clientUserId)) throw notFoundError;
  const enrollmentIds = await EnrolledClient.distinct('_id', { userId: clientUserId, coachId: coach._id, isDeleted: { $ne: true } });
  if (enrollmentIds.length === 0) throw notFoundError;
  return enrollmentIds;
};

/**
 * GET /coach/clients/:userId/graph-stats/daily - the member's Graph Stats as
 * they see them. Daily: the full history, as the coach's Daily Update History
 * already shows it.
 */
export const getDailyGraphStatsForCoach = async (coachUserId, clientUserId, options = {}) => {
  await clientEnrollmentsOfCoach(coachUserId, clientUserId);
  return getDailyGraphStats(clientUserId, options);
};

/**
 * GET /coach/clients/:userId/graph-stats/weekly - only the Weekly Updates from
 * this coach's cycles, as the coach's Weekly Update list shows them.
 */
export const getWeeklyGraphStatsForCoach = async (coachUserId, clientUserId, options = {}) =>
  getWeeklyGraphStats(clientUserId, { ...options, enrollmentIds: await clientEnrollmentsOfCoach(coachUserId, clientUserId) });

export default { getDailyGraphStats, getWeeklyGraphStats, getDailyGraphStatsForCoach, getWeeklyGraphStatsForCoach };
