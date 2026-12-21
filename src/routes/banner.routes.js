import { Router } from 'express';

import { getPublicBanners } from '../controllers/banner.controller.js';

/**
 * GET /api/banners - the live Home carousel, no authentication (like /faqs).
 * Read-only; managing banners stays on /api/admin/banners behind the admin role.
 */
const router = Router();

router.get('/', getPublicBanners);

export default router;
