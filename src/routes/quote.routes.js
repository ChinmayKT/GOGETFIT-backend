import { Router } from 'express';

import { getPublicQuotes } from '../controllers/quote.controller.js';

/**
 * GET /api/quotes - every motivational quote as { id, text }, no
 * authentication (legacy GetQuotes was public too). The app picks one at
 * random per launch. Creating, editing and deleting stay on
 * /api/admin/quotes behind the admin role.
 */
const router = Router();

router.get('/', getPublicQuotes);

export default router;
