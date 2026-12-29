import { Router } from 'express';

import accountRoutes from './account.routes.js';
import adminRoutes from './admin.routes.js';
import ambassadorRoutes from './ambassador.routes.js';
import authRoutes from './auth.routes.js';
import callRequestRoutes from './call-request.routes.js';
import coachRoutes from './coach.routes.js';
import coachWorkspaceRoutes from './coach-workspace.routes.js';
import bannerRoutes from './banner.routes.js';
import faqRoutes from './faq.routes.js';
import quoteRoutes from './quote.routes.js';
import introVideoRoutes from './intro-video.routes.js';
import talksRoutes from './talks.routes.js';
import feedRoutes from './feed.routes.js';
import foodRoutes from './food.routes.js';
import freeDietPlanRoutes from './free-diet-plan.routes.js';
import planRoutes from './plan.routes.js';
import userRoutes from './user.routes.js';
import shareRoutes from './share.routes.js';
import announcementRoutes from './announcement.routes.js';

const router = Router();

router.use('/auth', authRoutes);
router.use('/users', userRoutes);
// The signed-in account itself: self-service deletion.
router.use('/account', accountRoutes);
// Member-facing template reads. The admin CRUD stays under /admin.
router.use('/free-diet-plans', freeDietPlanRoutes);
// The Food database, read-only, any signed-in user. Food management stays under /admin.
router.use('/foods', foodRoutes);
// The public plans catalogue (no authentication). Plan management stays under /admin.
router.use('/plans', planRoutes);
// The FAQs, public and read-only. Creating and editing stay under /admin.
router.use('/faqs', faqRoutes);
// The Home carousel banners, public and read-only. Managing them stays under /admin.
router.use('/banners', bannerRoutes);
router.use('/quotes', quoteRoutes);
// Introductory Videos (Journey Module 3), read-only. Managing them stays under /admin.
router.use('/intro-videos', introVideoRoutes);

router.use('/talks', talksRoutes);
// Member-facing coach discovery (read-only). Coach management stays under /admin.
router.use('/coaches', coachRoutes);
// The signed-in coach's own workspace (coach role only).
router.use('/coach', coachWorkspaceRoutes);
// The Feed: reading, likes and saves for any signed-in account.
router.use('/feed', feedRoutes);
// The signed-in user's own Brand Ambassador profile and registration.
router.use('/ambassadors', ambassadorRoutes);
// Callback Requests: a member asks the sales team to call about their cart.
router.use('/call-requests', callRequestRoutes);
// Share Analytics: how a member's share-button tap ended.
router.use('/shares', shareRoutes);
// App Announcements: the cards due for this member now, and their interactions.
router.use('/announcements', announcementRoutes);
// Admin Portal surface. Authentication and role checks live inside.
router.use('/admin', adminRoutes);

export default router;
