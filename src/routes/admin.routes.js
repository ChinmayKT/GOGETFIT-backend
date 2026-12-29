import { Router } from 'express';

import { ROLE_ADMIN } from '../constants/roles.js';
import {
  getAdminMe,
  getAdminUserById,
  getAdminUsers,
  patchAdminUser,
  postAdminUser,
} from '../controllers/admin.controller.js';
import {
  deleteCoachCertification,
  deleteCoachImage,
  getCoach,
  getCoachCapacityForAdmin,
  getCoachClientsForAdmin,
  getCoaches,
  patchCoach,
  patchCoachCertification,
  postCoach,
  postCoachCertification,
  putCoachCertificationFile,
  putCoachImage,
  searchUserByPhone,
} from '../controllers/coach.controller.js';
import {
  deleteFreeDietPlan,
  getFreeDietPlan,
  getUserFreeDietPlan,
  getFreeDietPlans,
  patchFreeDietPlan,
  postFreeDietPlan,
} from '../controllers/free-diet-plan.controller.js';
import {
  deleteGogetfitPlan,
  deleteGogetfitPlanImage,
  getGogetfitPlan,
  getGogetfitPlans,
  patchGogetfitPlan,
  postGogetfitPlan,
  putGogetfitPlanImage,
} from '../controllers/gogetfit-plan.controller.js';
import { getCoupon, getCoupons, patchCoupon, postCoupon } from '../controllers/coupon.controller.js';
import { getAdminFaq, getAdminFaqs, patchFaq, postFaq } from '../controllers/faq.controller.js';
import {
  getAdminBanner,
  getAdminBanners,
  patchBanner,
  postBanner,
  postMoveBanner,
  putBannerImage,
  putBannerMedia,
  removeBanner,
} from '../controllers/banner.controller.js';
import {
  deleteAnnouncementImage,
  getAdminAnnouncement,
  getAdminAnnouncements,
  getAnnouncementAnalytics,
  patchAnnouncement,
  postAnnouncement,
  postDuplicateAnnouncement,
  postPauseAnnouncement,
  postPublishAnnouncement,
  postResumeAnnouncement,
  putAnnouncementImage,
  removeAnnouncement,
} from '../controllers/announcement.controller.js';
import { getAdminQuote, getAdminQuotes, patchQuote, postQuote, removeQuote } from '../controllers/quote.controller.js';
import { getAdminDashboardAnalytics } from '../controllers/dashboard.controller.js';
import { appAnalytics } from '../services/app-analytics.service.js';
import { getAdminFinanceOverviewKpis, getAdminRevenueByBusinessType, getAdminRevenueByCoach, getAdminRevenueByPackage } from '../controllers/finance.controller.js';
import {
  deleteIntroVideo,
  deleteIntroVideoMedia,
  getIntroVideo,
  getIntroVideos,
  postIntroVideo,
  postIntroVideoRestore,
  putIntroVideo,
  putIntroVideoMedia,
} from '../controllers/intro-video.controller.js';
import {
  getAdminAmbassador,
  getAdminAmbassadorActivity,
  getAdminAmbassadorAnalytics,
  getAdminAmbassadorPayouts,
  getAdminAmbassadorReferralPlans,
  getAdminAmbassadorReferrals,
  getAdminAmbassadorSummary,
  getAdminAmbassadors,
  getAdminReferral,
  patchAdminAmbassadorCommission,
  patchAdminAmbassadorStatus,
  postAdminAmbassadorPayout,
} from '../controllers/brand-ambassador.controller.js';
import {
  deleteFood,
  deleteFoodImage,
  getFood,
  getFoods,
  postFood,
  putFood,
  putFoodImage,
} from '../controllers/food.controller.js';
import {
  getEnrolledClient,
  getEnrolledClients,
  postEnrolledClient,
} from '../controllers/enrolled-client.controller.js';
import { getGroupCandidates, getGroupPurchase, getGroupPurchases, postGroupMembers } from '../controllers/group-enrollment.controller.js';
import {
  deleteWorkout,
  deleteWorkoutMedia,
  getWorkout,
  getWorkouts,
  postWorkout,
  postWorkoutRestore,
  putWorkout,
  putWorkoutMedia,
} from '../controllers/workout.controller.js';
import { getAdminCartItems } from '../controllers/admin-cart.controller.js';
import {
  getAdminCallRequest,
  getAdminCallRequests,
  patchCompleteCallRequest,
  patchReopenCallRequest,
} from '../controllers/call-request.controller.js';
import { getUserQuestionnairesForAdmin } from '../controllers/questionnaire.controller.js';
import { getUserBodyMetricsForAdmin } from '../controllers/body-metrics.controller.js';
import { getUserWorkoutPlansForAdmin } from '../controllers/workout-plan.controller.js';
import {
  getAdminEnrollmentDietPlanCreateData,
  getUserDietPlansForAdmin,
  postAdminEnrollmentDietPlan,
} from '../controllers/diet-plan.controller.js';
import {
  getAdminAccountDeletionExport,
  getAdminAccountDeletionRecords,
  getAdminAccountDeletions,
} from '../controllers/account-deletion.controller.js';
import { requireAuth, requireRole } from '../middleware/auth.middleware.js';
import { rateLimit } from '../middleware/rate-limit.middleware.js';
import { ERROR_CODES, notFound } from '../utils/errors.js';
import {
  listShareContents,
  listShareUsers,
  parseShareContentKey,
  shareAnalyticsSummary,
  shareContentDetail,
  shareUserDetail,
  validateShareContentsQuery,
  validateShareQuery,
  validateShareUsersQuery,
} from '../services/share-event.service.js';
import adminTalksRoutes from './admin-talks.routes.js';
import { rawBannerMediaBody, rawCertificateBody, rawImageBody, rawVideoBody } from '../middleware/upload.middleware.js';

const router = Router();

/**
 * Every route below is gated twice, on the server, on every request:
 *   requireAuth          - valid token, user still exists, status === 'active'
 *   requireRole('admin') - stored roles array contains "admin"
 *
 * Applied with router.use so a route added later cannot accidentally be left
 * unprotected by forgetting to list the middleware.
 */
router.use(requireAuth, requireRole(ROLE_ADMIN));

// TALKS management (its own module and collections).
router.use('/talks', adminTalksRoutes);

router.get('/me', getAdminMe);

// Dashboard: KPIs and monthly trends computed from users' app sessions and enrollments.
router.get('/dashboard/analytics', getAdminDashboardAnalytics);
// Finance: revenue split into Brand Ambassadors / Coaching Plans (first purchase) / Renewals (later purchases).
// Finance Overview KPI cards (total, this month vs same days last month, payments, new enrollments, refunds, AOV).
router.get('/finance/overview/kpis', getAdminFinanceOverviewKpis);
router.get('/finance/revenue/business-types', getAdminRevenueByBusinessType);
// Finance: revenue per purchased plan, ranked by money collected.
router.get('/finance/revenue/packages', getAdminRevenueByPackage);
// Finance: enrollments and revenue per coach of the purchase (never the client's current coach).
router.get('/finance/revenue/coaches', getAdminRevenueByCoach);
router.get('/users', getAdminUsers);
// Onboard a normal user (role "user" only) - the admin entry point into the app's onboarding.
router.post('/users', postAdminUser);
// Registered before /users/:id so "search" is never read as an id.
router.get('/users/search', searchUserByPhone);
router.get('/users/:id', getAdminUserById);
router.get('/users/:id/questionnaires', getUserQuestionnairesForAdmin);
router.get('/users/:id/body-metrics', getUserBodyMetricsForAdmin);
// Coach-assigned diet plans, read-only, with the day schedule the member sees.
router.get('/users/:id/diet-plans', getUserDietPlansForAdmin);
// Coach-assigned workout plans, read-only, in the member's precedence order.
router.get('/users/:id/workout-plans', getUserWorkoutPlansForAdmin);
// Add Diet Plan: the profile values to open with, then a NEW plan for one
// enrollment - the coach's own creation logic, client/coach from the enrollment.
router.get('/enrollments/:enrollmentId/diet-plan/create-data', getAdminEnrollmentDietPlanCreateData);
router.post('/enrollments/:enrollmentId/diet-plans', postAdminEnrollmentDietPlan);
// The Free Diet Plan the member received (profile-matched template), read-only.
router.get('/users/:id/free-diet-plan', getUserFreeDietPlan);
router.patch('/users/:id', patchAdminUser);

// Coach profiles. A coach is an existing user plus a Coach document; there is
// no DELETE - deactivation is PATCH { status: "inactive" }.
router.get('/coaches', getCoaches);
router.post('/coaches', postCoach);
router.get('/coaches/:id', getCoach);
router.get('/coaches/:id/capacity', getCoachCapacityForAdmin);
// The coach's clients: statistics + every non-deleted enrollment with them.
router.get('/coaches/:id/clients', getCoachClientsForAdmin);
router.patch('/coaches/:id', patchCoach);
// The coach's own pictures - separate from the user's avatar and from each other.
router.put('/coaches/:id/profile-picture', rawImageBody, putCoachImage('profilePicture'));
router.delete('/coaches/:id/profile-picture', deleteCoachImage('profilePicture'));
router.put('/coaches/:id/cover-picture', rawImageBody, putCoachImage('coverPicture'));
router.delete('/coaches/:id/cover-picture', deleteCoachImage('coverPicture'));
// The coach's certifications: each its own file (image or PDF) plus details.
router.post('/coaches/:id/certifications', rawCertificateBody, postCoachCertification);
router.patch('/coaches/:id/certifications/:certificationId', patchCoachCertification);
router.put('/coaches/:id/certifications/:certificationId/file', rawCertificateBody, putCoachCertificationFile);
router.delete('/coaches/:id/certifications/:certificationId', deleteCoachCertification);

// Free Diet Plan templates (legacy Diet/PlanList).
router.get('/free-diet-plans', getFreeDietPlans);
router.post('/free-diet-plans', postFreeDietPlan);
router.get('/free-diet-plans/:id', getFreeDietPlan);
router.patch('/free-diet-plans/:id', patchFreeDietPlan);
router.delete('/free-diet-plans/:id', deleteFreeDietPlan);

// GoGetFit Plans (legacy m_package). DELETE archives; PATCH { status } restores.
// Enrolled clients: one document per purchase. Related User / Coach / Plan /
// Coupon documents are joined for display, never copied onto the enrollment.
// POST is the admin manual enrollment (Add Client).
// "In cart": members who added a plan and have not bought it. Purchased items
// leave this list on their own - the purchase flips the cart item's status in
// the same transaction that creates the enrollment.
router.get('/cart-items', getAdminCartItems);
// Callback Requests: members who asked to be called about their cart. Only
// complete / reopen change callStatus.
router.get('/call-requests', getAdminCallRequests);
router.get('/call-requests/:id', getAdminCallRequest);
router.patch('/call-requests/:id/complete', patchCompleteCallRequest);
router.patch('/call-requests/:id/reopen', patchReopenCallRequest);

router.get('/enrolled-clients', getEnrolledClients);
router.post('/enrolled-clients', postEnrolledClient);
router.get('/enrolled-clients/:id', getEnrolledClient);

// Group plans: add members to a purchase that already paid for them (Add
// Client > Multi-Member Plan). No payment, no coach slots, no new purchase.
router.get('/group-purchases', getGroupPurchases);
router.get('/group-purchases/:id', getGroupPurchase);
router.get('/group-purchases/:id/candidates', getGroupCandidates);
router.post('/group-purchases/:id/members', postGroupMembers);

router.get('/gogetfit-plans', getGogetfitPlans);
router.post('/gogetfit-plans', postGogetfitPlan);
router.get('/gogetfit-plans/:id', getGogetfitPlan);
router.patch('/gogetfit-plans/:id', patchGogetfitPlan);
router.delete('/gogetfit-plans/:id', deleteGogetfitPlan);
// The plan's 3:1 cover image - its own lifecycle, never part of the plan PATCH.
router.put('/gogetfit-plans/:id/image', rawImageBody, putGogetfitPlanImage);
router.delete('/gogetfit-plans/:id/image', deleteGogetfitPlanImage);

// Food Database (legacy m_food + r_food_energy, now one document per food).
// DELETE archives; PUT/PATCH { status: "active" } restores. A migrated food's
// legacy block is immutable - the validator refuses it in a write body.
router.get('/foods', getFoods);
router.post('/foods', postFood);
router.get('/foods/:id', getFood);
router.put('/foods/:id', putFood);
router.patch('/foods/:id', putFood);
router.delete('/foods/:id', deleteFood);
// The food picture - its own lifecycle, never part of the food write body.
router.put('/foods/:id/image', rawImageBody, putFoodImage);
router.delete('/foods/:id/image', deleteFoodImage);

// Workouts (legacy m_workout). DELETE archives and POST /restore brings it
// back: 175 of the migrated workouts are referenced by legacy workout plans, so
// a document is never removed. Video and thumbnail have their own endpoints, so
// a text-only edit never touches a file - the legacy rule, kept.
router.get('/workouts', getWorkouts);
router.post('/workouts', postWorkout);
router.get('/workouts/:id', getWorkout);
router.put('/workouts/:id', putWorkout);
router.patch('/workouts/:id', putWorkout);
router.delete('/workouts/:id', deleteWorkout);
router.post('/workouts/:id/restore', postWorkoutRestore);
router.put('/workouts/:id/video', rawVideoBody, putWorkoutMedia('video'));
router.delete('/workouts/:id/video', deleteWorkoutMedia('video'));
router.put('/workouts/:id/thumbnail', rawImageBody, putWorkoutMedia('thumbnail'));
router.delete('/workouts/:id/thumbnail', deleteWorkoutMedia('thumbnail'));
// Introductory Videos - their own collection, managed like workouts (DELETE
// archives, POST /restore brings one back; media as raw bodies).
router.get('/intro-videos', getIntroVideos);
router.post('/intro-videos', postIntroVideo);
router.get('/intro-videos/:id', getIntroVideo);
router.put('/intro-videos/:id', putIntroVideo);
router.patch('/intro-videos/:id', putIntroVideo);
router.delete('/intro-videos/:id', deleteIntroVideo);
router.post('/intro-videos/:id/restore', postIntroVideoRestore);
router.put('/intro-videos/:id/video', rawVideoBody, putIntroVideoMedia('video'));
router.delete('/intro-videos/:id/video', deleteIntroVideoMedia('video'));
router.put('/intro-videos/:id/thumbnail', rawImageBody, putIntroVideoMedia('thumbnail'));
router.delete('/intro-videos/:id/thumbnail', deleteIntroVideoMedia('thumbnail'));

// Coupons. No delete/archive: status comes from the validity dates alone.
router.get('/coupons', getCoupons);
router.post('/coupons', postCoupon);
router.get('/coupons/:id', getCoupon);
router.patch('/coupons/:id', patchCoupon);
// FAQs: list, read, create, edit. No delete - legacy had none.
router.get('/faqs', getAdminFaqs);
router.post('/faqs', postFaq);
router.get('/faqs/:id', getAdminFaq);
router.patch('/faqs/:id', patchFaq);
// Home carousel banners: CRUD, the cropped image (raw body) and up/down ordering.
router.get('/banners', getAdminBanners);
router.post('/banners', postBanner);
router.get('/banners/:id', getAdminBanner);
router.patch('/banners/:id', patchBanner);
router.delete('/banners/:id', removeBanner);
router.put('/banners/:id/image', rawImageBody, putBannerImage);
router.put('/banners/:id/media', rawBannerMediaBody, putBannerMedia);
router.post('/banners/:id/move', postMoveBanner);

// App Announcements: CRUD, lifecycle (publish / pause / resume), copy, image, analytics.
router.get('/announcements', getAdminAnnouncements);
router.post('/announcements', postAnnouncement);
router.get('/announcements/:id', getAdminAnnouncement);
router.patch('/announcements/:id', patchAnnouncement);
router.delete('/announcements/:id', removeAnnouncement);
router.post('/announcements/:id/publish', postPublishAnnouncement);
router.post('/announcements/:id/pause', postPauseAnnouncement);
router.post('/announcements/:id/resume', postResumeAnnouncement);
router.post('/announcements/:id/duplicate', postDuplicateAnnouncement);
router.put('/announcements/:id/image', rawImageBody, putAnnouncementImage);
router.delete('/announcements/:id/image', deleteAnnouncementImage);
router.get('/announcements/:id/analytics', getAnnouncementAnalytics);
router.get('/quotes', getAdminQuotes);
router.post('/quotes', postQuote);
router.get('/quotes/:id', getAdminQuote);
router.patch('/quotes/:id', patchQuote);
router.put('/quotes/:id', patchQuote);
router.delete('/quotes/:id', removeQuote);

// Brand Ambassadors: profiles, full referral transactions, commission ledger,
// audit trail. Admin-only like everything here; ambassadors see aggregates only.
router.get('/ambassadors', getAdminAmbassadors);
router.get('/ambassadors/summary', getAdminAmbassadorSummary);
router.get('/ambassadors/:id', getAdminAmbassador);
router.patch('/ambassadors/:id/status', patchAdminAmbassadorStatus);
router.get('/ambassadors/:id/referrals', getAdminAmbassadorReferrals);
router.get('/ambassadors/:id/referral-plans', getAdminAmbassadorReferralPlans);
router.patch('/ambassadors/:id/commission', patchAdminAmbassadorCommission);
router.get('/ambassadors/:id/payouts', getAdminAmbassadorPayouts);
router.post('/ambassadors/:id/payouts', postAdminAmbassadorPayout);
router.get('/ambassadors/:id/activity', getAdminAmbassadorActivity);
router.get('/ambassador-referrals/:id', getAdminReferral);
// Brand Ambassador Analytics: coupon usage, enrollments and revenue (read-only).
router.get('/ambassador-analytics', getAdminAmbassadorAnalytics);
// Account Deletions (read-only, anonymous): KPIs, reasons, trend, records, CSV export.
const deletionAnalyticsLimit = rateLimit({ limit: 120, windowMs: 60 * 1000, keys: (req) => [`admin-deletions:${req.user._id}`] });
const deletionExportLimit = rateLimit({ limit: 10, windowMs: 60 * 60 * 1000, keys: (req) => [`admin-deletions-export:${req.user._id}`] });
router.get('/account-deletions', deletionAnalyticsLimit, getAdminAccountDeletions);
router.get('/account-deletions/records', deletionAnalyticsLimit, getAdminAccountDeletionRecords);
router.get('/account-deletions/export', deletionExportLimit, getAdminAccountDeletionExport);
// App Analytics: distinct active app users (DAU / WAU / MAU) and the platform split (read-only).
router.get('/app-analytics', async (_req, res, next) => {
  try {
    res.json({ success: true, data: await appAnalytics() });
  } catch (error) {
    next(error);
  }
});
// Share Analytics (read-only): headline figures for a period, the ranked
// members and content 25 per page, and one member's or item's detail.
const shareRoute = (load) => async (req, res, next) => {
  try {
    const data = await load(req);
    if (data === null) throw notFound(ERROR_CODES.USER_NOT_FOUND, 'Member not found');
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
};
router.get('/share-analytics', shareRoute((req) => shareAnalyticsSummary(validateShareQuery(req.query))));
router.get('/share-analytics/users', shareRoute((req) => listShareUsers(validateShareUsersQuery(req.query))));
router.get('/share-analytics/users/:id', shareRoute((req) => shareUserDetail({ ...validateShareQuery(req.query), page: req.query.page }, req.params.id)));
router.get('/share-analytics/contents', shareRoute((req) => listShareContents(validateShareContentsQuery(req.query))));
router.get('/share-analytics/contents/:key', shareRoute((req) => shareContentDetail(validateShareQuery(req.query), parseShareContentKey(req.params.key))));

export default router;
