import { Router } from 'express';

import {
  deleteProfilePicture,
  getMe,
  patchProfile,
  putProfilePicture,
} from '../controllers/user.controller.js';
import { getMyDietPlan, getMyDietPlanHistory } from '../controllers/diet-plan.controller.js';
import { getMyWorkoutPlan, getMyWorkoutPlans } from '../controllers/workout-plan.controller.js';
import { getMyFoodLog, getMyFoodLogHistory, putMyFoodLog, putMyFoodLogMealImage } from '../controllers/food-log.controller.js';
import {
  getMyDailyUpdate,
  getMyDailyUpdates,
  getMyRewards,
  getMyStreakCalendar,
  putMyDailyUpdate,
} from '../controllers/daily-update.controller.js';
import { getMySavedPosts } from '../controllers/feed.controller.js';
import { getMyDailyGraphStats, getMyWeeklyGraphStats } from '../controllers/graph-stats.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { rawImageBody, rawVideoBody } from '../middleware/upload.middleware.js';
import {
  deleteMyBodyMetricsMedia,
  getMyBodyMetrics,
  getMyBodyMetricsList,
  postMyBodyMetrics,
  putMyBodyMetricsMedia,
} from '../controllers/body-metrics.controller.js';
import {
  deleteMyWeeklyUpdateMedia,
  getMyWeeklyUpdate,
  getMyWeeklyUpdates,
  postMyWeeklyUpdate,
  putMyWeeklyUpdateMedia,
} from '../controllers/weekly-update.controller.js';
import {
  deleteCartItem,
  getCart,
  getMemberCoupons,
  postCartItem,
  postCartPurchase,
  postCartQuote,
} from '../controllers/cart.controller.js';
import { getMyCoach, getMyEnrollments, getMyPlanStatus } from '../controllers/member-enrollment.controller.js';
import {
  getMyQuestionnaire,
  getMyQuestionnaires,
  postMyQuestionnaire,
} from '../controllers/questionnaire.controller.js';

const router = Router();

router.get('/me', requireAuth, getMe);
// The coach-assigned diet plan the member sees on a day (default today). Read-only.
router.get('/me/diet-plan', requireAuth, getMyDietPlan);
// The member's workout plan on a day (default today): one plan, the newest where several share it.
router.get('/me/workout-plan', requireAuth, getMyWorkoutPlan);
// History: every workout plan of the signed-in member (no id parameter to tamper with).
router.get('/me/workout-plans', requireAuth, getMyWorkoutPlans);
// The member's previous diet plans, one per logical plan. Read-only.
router.get('/me/diet-plans/history', requireAuth, getMyDietPlanHistory);
// The member's Intake food log: a day's log (default today), and today's submission.
router.get('/me/food-log', requireAuth, getMyFoodLog);
router.get('/me/food-log/history', requireAuth, getMyFoodLogHistory);
router.put('/me/food-log', requireAuth, putMyFoodLog);
router.put('/me/food-log/meals/:meal/image', requireAuth, rawImageBody, putMyFoodLogMealImage);
router.get('/me/daily-updates', requireAuth, getMyDailyUpdates);
router.get('/me/daily-updates/:date', requireAuth, getMyDailyUpdate);
router.put('/me/daily-updates/:date', requireAuth, putMyDailyUpdate);
router.get('/me/rewards', requireAuth, getMyRewards);
router.get('/me/streak-calendar', requireAuth, getMyStreakCalendar);
// Graph Stats: the member's complete Daily / Weekly history as chart points.
router.get('/me/graph-stats/daily', requireAuth, getMyDailyGraphStats);
router.get('/me/graph-stats/weekly', requireAuth, getMyWeeklyGraphStats);
// The Feed posts this account saved (private).
router.get('/me/saved-posts', requireAuth, getMySavedPosts);
router.patch('/me/profile', requireAuth, patchProfile);

// The avatar is always editable by its owner, independent of the email lock.
router.put('/me/profile-picture', requireAuth, rawImageBody, putProfilePicture);
router.delete('/me/profile-picture', requireAuth, deleteProfilePicture);

/**
 * The member's cart. The owner is always the authenticated user: there is no
 * route that takes a userId, so one member can never read or change another's
 * cart. Purchase creates the enrollment and empties the item from the cart in
 * one transaction.
 */
router.get('/me/cart', requireAuth, getCart);
router.post('/me/cart', requireAuth, postCartItem);
router.delete('/me/cart/:cartItemId', requireAuth, deleteCartItem);
// Authoritative totals - the app never computes a discount of its own.
router.post('/me/cart/:cartItemId/quote', requireAuth, postCartQuote);
router.post('/me/cart/:cartItemId/purchase', requireAuth, postCartPurchase);
// Coupons a member may choose at checkout: public and valid today.
router.get('/me/coupons', requireAuth, getMemberCoupons);

/**
 * The member's own coaching history. Scoped to the authenticated user: there is
 * no userId parameter, so one member cannot read another's purchases.
 */
router.get('/me/enrollments', requireAuth, getMyEnrollments);
// The coach on the member's active enrollment, or null when there is none.
router.get('/me/coach', requireAuth, getMyCoach);
// The member's plan state (lifecycle + access) for the app's shared cache.
router.get('/me/plan-status', requireAuth, getMyPlanStatus);

/**
 * The onboarding questionnaire, scoped to one of the member's own enrollments.
 *
 * The enrollment id in the path is the only thing the client chooses, and it is
 * resolved against the authenticated user's own enrollments - so changing it
 * cannot reach another member's questionnaire. The coach is read off the
 * enrollment; neither route accepts a userId or a coachId.
 */
// The member's whole questionnaire history, newest submission first. Scoped to
// the authenticated user, so there is nothing to tamper with but the status.
router.get('/me/questionnaires', requireAuth, getMyQuestionnaires);
router.get('/me/enrollments/:enrollmentId/questionnaire', requireAuth, getMyQuestionnaire);
router.post('/me/enrollments/:enrollmentId/questionnaire', requireAuth, postMyQuestionnaire);

/**
 * Body Metrics, scoped to one of the member's own enrollments exactly like the
 * questionnaire. Media go through their own raw-bytes route per slot: the video
 * with the video size limit, the photos with the image limit.
 */
const bodyMetricsMediaBody = (req, res, next) =>
  (req.params.slot === 'video' ? rawVideoBody : rawImageBody)(req, res, next);

router.get('/me/body-metrics', requireAuth, getMyBodyMetricsList);
router.get('/me/enrollments/:enrollmentId/body-metrics', requireAuth, getMyBodyMetrics);
router.post('/me/enrollments/:enrollmentId/body-metrics', requireAuth, postMyBodyMetrics);
router.put('/me/enrollments/:enrollmentId/body-metrics/media/:slot', requireAuth, bodyMetricsMediaBody, putMyBodyMetricsMedia);
router.delete('/me/enrollments/:enrollmentId/body-metrics/media/:slot', requireAuth, deleteMyBodyMetricsMedia);

/**
 * Weekly Updates: the member's own, resolved to their enrollment server-side.
 * Photos (and the optional video) are uploaded into today's draft first, as
 * raw bytes per slot; the POST then submits the nine measurements over them.
 */
router.get('/me/weekly-updates', requireAuth, getMyWeeklyUpdates);
router.post('/me/weekly-updates', requireAuth, postMyWeeklyUpdate);
router.get('/me/weekly-updates/:date', requireAuth, getMyWeeklyUpdate);
router.put('/me/weekly-updates/:date/media/:slot', requireAuth, bodyMetricsMediaBody, putMyWeeklyUpdateMedia);
router.delete('/me/weekly-updates/:date/media/:slot', requireAuth, deleteMyWeeklyUpdateMedia);

export default router;
