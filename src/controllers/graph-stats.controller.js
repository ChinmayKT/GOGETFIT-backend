import {
  getDailyGraphStats,
  getDailyGraphStatsForCoach,
  getWeeklyGraphStats,
  getWeeklyGraphStatsForCoach,
} from '../services/graph-stats.service.js';

/**
 * Graph Stats. The member is always `req.user._id`; a coach reads one of
 * their own clients (`:userId`), checked against the coach from the token.
 */

const handle = (fn) => async (req, res, next) => {
  try {
    res.status(200).json({ success: true, data: await fn(req) });
  } catch (error) {
    next(error);
  }
};

/** GET /api/users/me/graph-stats/daily */
export const getMyDailyGraphStats = handle((req) => getDailyGraphStats(req.user._id, { timezone: req.timezone }));

/** GET /api/users/me/graph-stats/weekly */
export const getMyWeeklyGraphStats = handle((req) => getWeeklyGraphStats(req.user._id, { timezone: req.timezone }));

/** GET /api/coach/clients/:userId/graph-stats/daily */
export const getCoachClientDailyGraphStats = handle((req) => getDailyGraphStatsForCoach(req.user._id, req.params.userId));

/** GET /api/coach/clients/:userId/graph-stats/weekly */
export const getCoachClientWeeklyGraphStats = handle((req) => getWeeklyGraphStatsForCoach(req.user._id, req.params.userId));
