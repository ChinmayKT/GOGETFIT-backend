import { Router } from 'express';

import { getCallRequestEligibility, postCallRequest } from '../controllers/call-request.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';

/**
 * /api/call-requests - a member asks for a callback about their cart (one
 * pending request at a time) and checks whether they may ask again. The
 * Admin Portal side lives under /api/admin/call-requests.
 */
const router = Router();

router.get('/eligibility', requireAuth, getCallRequestEligibility);
router.post('/', requireAuth, postCallRequest);

export default router;
