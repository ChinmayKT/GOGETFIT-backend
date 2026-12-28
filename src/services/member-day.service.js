import DailyUpdate from '../models/daily-update.model.js';
import FoodLog from '../models/food-log.model.js';
import User from '../models/user.model.js';
import WeeklyUpdate from '../models/weekly-update.model.js';
import { dayNotBefore, userTimezoneOf, userToday } from '../utils/user-timezone.js';

/**
 * The member's day for day-keyed writes (docs/timezone.md, policy rule 4):
 * their own today in their governing zone, floored at the newest day key they
 * already wrote - so a westward trip or timezone switch never reopens a day
 * that was already used (no 4th Intake, no second Daily Update reward for the
 * same real day). Day keys compare as strings.
 *
 * Each lookup is one indexed query ({clientId, day} index, newest first,
 * limit 1); nothing is written.
 */

const latestDayOf = async (Model, filter, field) => {
  const doc = await Model.findOne(filter, { [field]: 1, _id: 0 }).sort({ [field]: -1 }).lean();
  return doc?.[field] ?? null;
};

const later = (a, b) => (!a ? b : !b ? a : a > b ? a : b);

/**
 * Intake and Daily Update share one day: the member's today, never before
 * the newest Food Log or Daily Update day they already have. (A Daily Update
 * needs that day's Intake, so the two must agree on which day it is.)
 */
export const memberDailyDayOf = async (clientId, now, timeZone) => {
  const [log, update] = await Promise.all([
    latestDayOf(FoodLog, { clientId }, 'logDate'),
    latestDayOf(DailyUpdate, { clientId }, 'date'),
  ]);
  return dayNotBefore(userToday(now, timeZone), later(log, update));
};

/** Weekly Update: the member's today, never before their newest report date (draft or submitted). */
export const memberWeeklyDayOf = async (clientId, now, timeZone) =>
  dayNotBefore(
    userToday(now, timeZone),
    await latestDayOf(WeeklyUpdate, { clientId, status: { $in: ['draft', 'submitted'] } }, 'reportDate'),
  );

/**
 * The governing zone of each of [userIds] at [now] (coach lists of clients):
 * one query for the whole page - never one per member. A Map keyed by the
 * user id string; unknown ids are simply absent (callers default to IST).
 */
export const timezonesOfUsers = async (userIds, now = new Date()) => {
  const ids = [...new Set(userIds.filter(Boolean).map(String))];
  if (ids.length === 0) return new Map();
  const users = await User.find({ _id: { $in: ids } }, { timezone: 1, timezonePending: 1 }).lean();
  return new Map(users.map((u) => [String(u._id), userTimezoneOf(u, now)]));
};

export default { memberDailyDayOf, memberWeeklyDayOf, timezonesOfUsers };
