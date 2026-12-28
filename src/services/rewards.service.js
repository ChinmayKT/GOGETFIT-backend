import mongoose from 'mongoose';

import logger from '../config/logger.js';
import DailyUpdate from '../models/daily-update.model.js';
import EnrolledClient, {
  currentEnrollmentOf,
  enrollmentLifecycle,
  enrollmentLifecycleOnDay,
  enrollmentStatus,
} from '../models/enrolled-client.model.js';
import GoGetFitCoins from '../models/gogetfit-coins.model.js';
import Streak from '../models/streak.model.js';
import { DEFAULT_USER_TIMEZONE, storageDayOf } from '../utils/user-timezone.js';
import { traced } from '../logging/index.js';

/**
 * GoGetFit Streak and Coins, earned by Daily Updates: each distinct plan day
 * with a submitted Daily Update counts once - one Streak day and 5 coins.
 *
 * Exactly once per day: the day's Daily Update record is claimed
 * (`rewardedAt`) in the SAME transaction that adds the Streak day and the
 * coins, so a repeat, a retry or a concurrent request for that day finds it
 * claimed and adds nothing - and a failure rolls all three back together.
 */

export const COINS_PER_DAY = 5;

/**
 * The member's plan active on [day] - the Daily Update's own day key, which
 * the server already resolved in the member's zone (enrollmentLifecycleOnDay:
 * started, first day reached, last day not passed, its stored days decoded
 * with storageDayOf) - with its dates, or null. A bought plan the coach has
 * not started, a scheduled one and an ended one earn nothing.
 */
const planOf = async (userId, day) => {
  const docs = await EnrolledClient.find({ userId, isDeleted: { $ne: true } })
    .sort({ enrollDate: -1, createdAt: -1, _id: -1 })
    .populate({ path: 'planId', select: 'durationWeeks' })
    .lean();
  const doc = docs.find((d) => enrollmentLifecycleOnDay(d, day) === 'active');
  if (!doc) return null;
  const weeks = doc.planId?.durationWeeks;
  return {
    enrollmentId: doc._id,
    coachId: doc.coachId ?? null,
    planId: doc.planId?._id ?? null,
    planStartDate: storageDayOf(doc.startDate),
    planEndDate: storageDayOf(doc.endDate),
    // The purchased length; without one, the days the dates span.
    planDays:
      Number.isFinite(weeks) && weeks > 0
        ? weeks * 7
        : Math.round((doc.endDate.getTime() - doc.startDate.getTime()) / 86_400_000),
  };
};

const summaryOf = (streak, coins, awarded) => ({
  currentStreak: streak?.currentStreak ?? 0,
  planDays: streak?.planDays ?? null,
  lastUpdatedDate: streak?.lastUpdatedDate ?? null,
  coins: { balance: coins?.balance ?? 0, totalEarned: coins?.totalEarned ?? 0 },
  rewardAwarded: awarded,
  coinsAwarded: awarded ? COINS_PER_DAY : 0,
});

/**
 * The days of the plan the member holds now - started or still waiting to
 * be (the newest enrollment that is neither deleted nor ended): its weeks × 7.
 * Only the plan's length - no dates are made up and nothing is started.
 */
const currentPlanDays = async (userId, now, timeZone) => {
  const docs = await EnrolledClient.find({ userId, isDeleted: { $ne: true } })
    .sort({ enrollDate: -1, createdAt: -1, _id: -1 })
    .populate({ path: 'planId', select: 'durationWeeks' })
    .lean();
  // The current plan first (currentEnrollmentOf) - never a plan bought during
  // it - else, as before, the newest one neither deleted nor ended.
  const doc =
    currentEnrollmentOf(docs, now, timeZone) ??
    docs.find((d) => ['active', 'not_started'].includes(enrollmentStatus(d, now, timeZone)));
  const weeks = doc?.planId?.durationWeeks;
  return Number.isFinite(weeks) && weeks > 0 ? weeks * 7 : null;
};

/** A streak's plan is over: it expired, or was stopped or deleted. */
const ENDED = new Set(['completed', 'stopped', 'deleted']);

/**
 * The member's Streak and Coins as stored (zeros with none yet). Before
 * their first counted day, planDays is their current plan's length - so a
 * bought plan reads "0 / 84" - or null with no plan.
 *
 * Once the plan the streak was counted on has ended, the streak reads 0 (and
 * planDays the plan held now) - the next plan's first day starts a new count.
 * The Coins are never touched by that: earned and unspent, they stay. A plan
 * bought during the running one changes nothing - the streak follows the
 * plan it was counted on. "Ended" is on the member's day ([timeZone]).
 */
export const getRewards = async (userId, now = new Date(), timeZone = DEFAULT_USER_TIMEZONE) => {
  const [streak, coins] = await Promise.all([
    Streak.findOne({ clientId: userId }).lean(),
    GoGetFitCoins.findOne({ clientId: userId }).lean(),
  ]);
  const plan = streak?.enrollmentId ? await EnrolledClient.findById(streak.enrollmentId).lean() : null;
  const ended = Boolean(streak) && (!plan || ENDED.has(enrollmentLifecycle(plan, now, timeZone)));
  const summary = summaryOf(ended ? null : streak, coins, false);
  if (!streak || ended) summary.planDays = await currentPlanDays(userId, now, timeZone);
  return summary;
};

/**
 * After [dailyUpdateId] (the member's Daily Update for [date]) was saved:
 * rewards the day if it is a day of the member's active plan, not rewarded
 * before, and the plan's count is not full. Returns the Streak and Coins as
 * they now stand, and whether this call rewarded.
 *
 * Once per day KEY: [date] is the record's day (the member's day, floored so
 * a timezone switch never reopens one), and the claim below is on that
 * record - so a zone change can never earn a second reward for a real day.
 * [timezone] only shapes the summary read afterwards (getRewards).
 */
const rewardDailyUpdateImpl = async ({ userId, dailyUpdateId, date, now = new Date(), timezone = DEFAULT_USER_TIMEZONE }) => {
  const plan = await planOf(userId, date);
  // Days of the active plan only.
  const inPlan = plan && date >= plan.planStartDate && date <= plan.planEndDate;
  if (!inPlan) return { ...(await getRewards(userId, now, timezone)), rewardAwarded: false, coinsAwarded: 0 };

  const session = await mongoose.startSession();
  let awarded = false;
  try {
    await session.withTransaction(async () => {
      awarded = false; // the callback may be retried
      const streak = await Streak.findOne({ clientId: userId }, null, { session }).lean();
      // A day of another plan starts that plan's count.
      const samePlan = streak && String(streak.enrollmentId) === String(plan.enrollmentId);
      const count = samePlan ? streak.currentStreak : 0;
      if (count >= plan.planDays) return; // the plan's days are all counted

      const claimed = await DailyUpdate.findOneAndUpdate(
        { _id: dailyUpdateId, clientId: userId, date, rewardedAt: null },
        { $set: { rewardedAt: now } },
        { session, new: true },
      ).lean();
      if (!claimed) return; // already rewarded

      const context = { enrollmentId: plan.enrollmentId, coachId: plan.coachId, planId: plan.planId };
      await Streak.updateOne(
        { clientId: userId },
        {
          $set: {
            ...context,
            planStartDate: plan.planStartDate,
            planEndDate: plan.planEndDate,
            planDays: plan.planDays,
            currentStreak: count + 1,
            lastUpdatedDate: date,
          },
          $setOnInsert: { clientId: userId, userId },
        },
        { session, upsert: true, runValidators: true },
      );
      await GoGetFitCoins.updateOne(
        { clientId: userId },
        { $set: context, $inc: { balance: COINS_PER_DAY, totalEarned: COINS_PER_DAY }, $setOnInsert: { clientId: userId, userId } },
        { session, upsert: true, runValidators: true },
      );
      awarded = true;
    });
  } finally {
    await session.endSession();
  }
  return { ...(await getRewards(userId, now, timezone)), rewardAwarded: awarded, coinsAwarded: awarded ? COINS_PER_DAY : 0 };
};

/**
 * [rewardDailyUpdate] that never fails the Daily Update itself: the update is
 * already saved, and a failed reward left nothing behind (rolled back), so
 * the day's next submission rewards it. Null when it could not be worked out.
 */
export const rewardDailyUpdateSafely = async (args) => {
  try {
    return await rewardDailyUpdate(args);
  } catch (error) {
    logger.error(`Daily Update reward failed for ${args.userId} on ${args.date}: ${error?.message}`);
    return null;
  }
};

// Execution logging: start / completion / failure of these operations, tied to the request.
export const rewardDailyUpdate = traced('rewards.rewardDailyUpdate', rewardDailyUpdateImpl, { event: 'REWARD_DAILY_UPDATE', describe: (args) => ({ userId: String(args?.userId ?? ''), dailyUpdateId: String(args?.dailyUpdateId ?? ''), date: args?.date }) });

export default { getRewards, rewardDailyUpdate, rewardDailyUpdateSafely };
