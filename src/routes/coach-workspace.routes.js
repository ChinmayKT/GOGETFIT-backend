import { Router } from 'express';

import { ROLE_COACH } from '../constants/roles.js';
import {
  getClientEnrollments,
  getClientQuestionnaires,
  getClients,
  getDashboard,
  getEnrollmentDietPlanCreateData,
  getEnrollmentQuestionnaire,
  postStartPlan,
  postStopPlan,
} from '../controllers/coach-workspace.controller.js';
import { getClientBodyMetricsForCoach, getEnrollmentBodyMetricsForCoach } from '../controllers/body-metrics.controller.js';
import {
  getCoachClientWeeklyUpdate,
  getCoachClientWeeklyUpdates,
  getCoachClientWeeklyUpdatesAll,
} from '../controllers/weekly-update.controller.js';
import {
  getCoachDietPlanLibrary,
  getCoachDietPlanLibraryItem,
  getCoachClientDietPlanForDay,
  getCoachClientDietPlans,
  getCoachClientDietPlanById,
  postCoachClientDietPlan,
  putCoachClientDietPlanTargets,
} from '../controllers/diet-plan.controller.js';
import { getCoachClientFoodLog, getCoachClientFoodLogHistory } from '../controllers/food-log.controller.js';
import { getCoachClientDailyUpdate, getCoachClientDailyUpdates } from '../controllers/daily-update.controller.js';
import { getCoachClientDailyGraphStats, getCoachClientWeeklyGraphStats } from '../controllers/graph-stats.controller.js';
import { getCoachWorkouts } from '../controllers/workout.controller.js';
import {
  getCoachClientWorkoutPlans,
  getCoachWorkoutPlanLibrary,
  getCoachWorkoutPlanLibraryItem,
  postCoachClientWorkoutPlan,
} from '../controllers/workout-plan.controller.js';
import { postCoachTransformation } from '../controllers/coach-transformation.controller.js';
import { requireAuth, requireRole } from '../middleware/auth.middleware.js';
import { rawImageBody, rawVideoBody } from '../middleware/upload.middleware.js';
import { rateLimit } from '../middleware/rate-limit.middleware.js';
import {
  getMyPosts,
  patchPost,
  postDraft,
  postPublish,
  putPostMedia,
  putPostThumbnail,
  removePost,
} from '../controllers/feed.controller.js';

/**
 * The Coach Workspace API: /api/coach/*. Only signed-in users holding the
 * "coach" role, and every handler works on the coach of the signed-in user -
 * never on a coach id sent by the client. (Member-facing coach browsing lives
 * at /api/coaches.)
 */
const router = Router();

router.use(requireAuth, requireRole(ROLE_COACH));

router.get('/dashboard', getDashboard);

// Feed authoring: draft -> upload each file -> publish. Limits are per account.
const HOUR = 60 * 60 * 1000;
const perAccount = (name, limit) => rateLimit({ limit, windowMs: HOUR, keys: (req) => [`${name}:${req.user._id}`] });
// The body parser follows the declared type; the bytes are still checked after.
const feedMediaBody = (req, res, next) => (req.is('video/mp4') ? rawVideoBody : rawImageBody)(req, res, next);

router.get('/feed/posts', getMyPosts);
router.post('/feed/posts', perAccount('feed-draft', 30), postDraft);
router.put('/feed/posts/:id/media/:index', perAccount('feed-upload', 300), feedMediaBody, putPostMedia);
router.put('/feed/posts/:id/media/:index/thumbnail', perAccount('feed-upload', 300), rawImageBody, putPostThumbnail);
router.post('/feed/posts/:id/publish', perAccount('feed-publish', 60), postPublish);
router.patch('/feed/posts/:id', patchPost);
router.delete('/feed/posts/:id', removePost);
// The coach's own clients, one row per member (their current/latest cycle).
router.get('/clients', getClients);
// One client's coaching cycles with this coach, current/latest first.
router.get('/clients/:userId/enrollments', getClientEnrollments);
// Questionnaire History: one client's submitted questionnaires across their enrollments with this coach.
router.get('/clients/:userId/questionnaires', getClientQuestionnaires);
// Body Metrics History: one client's submitted Body Metrics across their enrollments with this coach.
router.get('/clients/:userId/body-metrics', getClientBodyMetricsForCoach);
// View Weekly Update: one client's submitted Weekly Updates across their enrollments with this coach, paged.
router.get('/clients/:userId/weekly-updates', getCoachClientWeeklyUpdatesAll);
// One client's Graph Stats - the member's /users/me/graph-stats responses.
router.get('/clients/:userId/graph-stats/daily', getCoachClientDailyGraphStats);
router.get('/clients/:userId/graph-stats/weekly', getCoachClientWeeklyGraphStats);
// Submit Transformation: an image + title for one of the coach's clients (raw image body, ?title=).
router.post('/clients/:userId/transformations', rawImageBody, postCoachTransformation);
// The submitted questionnaire of one of the coach's own enrollments.
router.get('/enrollments/:enrollmentId/questionnaire', getEnrollmentQuestionnaire);
// Start Plan: the plan begins the next day (IST); dates saved on the enrollment.
router.post('/enrollments/:enrollmentId/start', postStartPlan);
// Stop Plan: permanently ends the client's running plan (never restartable).
router.post('/enrollments/:enrollmentId/stop', postStopPlan);
// The submitted Body Metrics of one of the coach's own enrollments.
router.get('/enrollments/:enrollmentId/body-metrics', getEnrollmentBodyMetricsForCoach);
// The submitted Weekly Updates of one of the coach's own enrollments, newest first.
router.get('/enrollments/:enrollmentId/weekly-updates', getCoachClientWeeklyUpdates);
router.get('/enrollments/:enrollmentId/weekly-updates/:date', getCoachClientWeeklyUpdate);
// The diet plans of the client in one of the coach's own enrollments (read-only).
router.get('/enrollments/:enrollmentId/diet-plans', getCoachClientDietPlans);
// The client's workout plans, read-only - the enrollment must be this coach's.
router.get('/enrollments/:enrollmentId/workout-plans', getCoachClientWorkoutPlans);
// Create Workout Plan: a NEW plan for the client, on the days chosen.
router.post('/enrollments/:enrollmentId/workout-plans', postCoachClientWorkoutPlan);
// A NEW diet plan for one of the coach's own enrollments (never an update).
router.post('/enrollments/:enrollmentId/diet-plans', postCoachClientDietPlan);
// Set Calorie Intake: the coach's daily targets on one of that client's plans.
router.put('/enrollments/:enrollmentId/diet-plans/:dietPlanId/coach-targets', putCoachClientDietPlanTargets);
// The plan that client sees on a day (?date=YYYY-MM-DD, default today).
router.get('/enrollments/:enrollmentId/diet-plan', getCoachClientDietPlanForDay);
// One of the client's plans by id - read only (e.g. a replaced plan).
router.get('/enrollments/:enrollmentId/diet-plans/:dietPlanId', getCoachClientDietPlanById);
// What the Create Diet Plan screen opens with: six values from the profile only (read-only).
router.get('/enrollments/:enrollmentId/diet-plan/create-data', getEnrollmentDietPlanCreateData);
// The Diet Plan library: the coach's own plans or every coach's, and one in full.
router.get('/diet-plans', getCoachDietPlanLibrary);
router.get('/diet-plans/:planId', getCoachDietPlanLibraryItem);
// ALL GOGETFIT WORKOUT PLANS: the library (YOU / ALL, searchable) and one plan in full.
router.get('/workout-plans', getCoachWorkoutPlanLibrary);
router.get('/workout-plans/:planId', getCoachWorkoutPlanLibraryItem);
// The active workouts a plan's blocks are filled from.
router.get('/workouts', getCoachWorkouts);
// The client's submitted food logs, read-only: the dates, and one day.
router.get('/enrollments/:enrollmentId/food-log/history', getCoachClientFoodLogHistory);
router.get('/enrollments/:enrollmentId/food-log', getCoachClientFoodLog);
router.get('/enrollments/:enrollmentId/daily-updates', getCoachClientDailyUpdates);
router.get('/enrollments/:enrollmentId/daily-updates/:date', getCoachClientDailyUpdate);

export default router;
