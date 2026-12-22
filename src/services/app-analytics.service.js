import env from '../config/env.js';
import User from '../models/user.model.js';
import UserActivityDay from '../models/user-activity-day.model.js';
import { businessDayOf } from '../utils/business-date.js';
import { now } from '../utils/clock.js';

/**
 * GET /api/admin/app-analytics - App Analytics' active users, from
 * user_activity_days (one row per user per IST day; see app-activity.service).
 *
 *   DAU on a day  = distinct users active that day.
 *   WAU on a day  = distinct users active in the 7 days ending that day.
 *   MAU on a day  = distinct users active in the 30 days ending that day.
 *
 * Never a sum of daily counts: a user in a window counts once however many
 * days they were active. Charts: DAU 1 point (today), WAU 7, MAU 30 - each
 * point its own rolling window, so MAU needs 59 days of rows.
 *
 * Platform: of the users active in the 30 days ending today, how many were
 * seen on Android, and on iOS. A user on both counts in each, so the two can
 * add up to more than MAU; a user whose app never named a platform is in
 * neither.
 *
 * One aggregation: the day-range match uses the `day` index, one group per
 * active user, a 0/1 flag per window, then one sum - nothing per user leaves
 * the database. Registered users is the Dashboard's count (every account).
 * No caching: the query is cheap and "today" must stay current.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const POINTS = { dau: 1, wau: 7, mau: 30 };
const WINDOW = { dau: 1, wau: 7, mau: 30 };

/** yyyy-mm-dd plus [n] calendar days (pure date arithmetic, no timezone). */
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** Every chart point's window ending [today]: { metric, date, from }. */
export const windowsFor = (today) =>
  Object.keys(POINTS).flatMap((metric) =>
    Array.from({ length: POINTS[metric] }, (_, i) => {
      const date = addDays(today, i - (POINTS[metric] - 1));
      return { metric, date, from: addDays(date, -(WINDOW[metric] - 1)) };
    }),
  );

const inRange = (from, to) => ({ $and: [{ $gte: ['$$a.d', from] }, { $lte: ['$$a.d', to] }] });
/** 1 when any of the user's active days matches [cond], else 0. */
const anyDay = (cond) => ({ $cond: [{ $anyElementTrue: [{ $map: { input: '$days', as: 'a', in: cond } }] }, 1, 0] });

export const appAnalytics = async ({ at = now() } = {}) => {
  const today = businessDayOf(at);
  const windows = windowsFor(today);
  const earliest = windows.reduce((min, w) => (w.from < min ? w.from : min), today);
  const monthFrom = addDays(today, -29);

  const flags = {
    ...Object.fromEntries(windows.map((w, i) => [`w${i}`, anyDay(inRange(w.from, w.date))])),
    android: anyDay({ $and: [inRange(monthFrom, today), { $in: ['android', '$$a.p'] }] }),
    ios: anyDay({ $and: [inRange(monthFrom, today), { $in: ['ios', '$$a.p'] }] }),
  };
  const sumsOf = Object.fromEntries(Object.keys(flags).map((k) => [k, { $sum: `$${k}` }]));

  const [[sums = {}], registeredUsers] = await Promise.all([
    UserActivityDay.aggregate([
      { $match: { day: { $gte: earliest, $lte: today } } },
      { $group: { _id: '$userId', days: { $push: { d: '$day', p: '$platforms' } } } },
      { $project: { _id: 0, ...flags } },
      { $group: { _id: null, ...sumsOf } },
    ]).allowDiskUse(true),
    User.countDocuments({}),
  ]);

  const series = { dau: [], wau: [], mau: [] };
  windows.forEach((w, i) => series[w.metric].push({ date: w.date, activeUsers: sums[`w${i}`] ?? 0 }));
  const last = (metric) => series[metric][series[metric].length - 1].activeUsers;

  return {
    timezone: env.businessTimezone,
    today,
    dau: last('dau'),
    wau: last('wau'),
    mau: last('mau'),
    registeredUsers,
    platform: { android: sums.android ?? 0, ios: sums.ios ?? 0 },
    series,
  };
};
