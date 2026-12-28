import { Router } from 'express';

import { getPublicQuotes } from '../controllers/quote.controller.js';

/**
 * GET /api/quotes - one random motivational quote, as a one-item list of
 * { id, text }, no authentication (legacy GetQuotes was public too). The app
 * shows it for the launch. Creating, editing and deleting stay on
 * /api/admin/quotes behind the admin role.
 */
const router = Router();

router.get('/', getPublicQuotes);

export default router;
