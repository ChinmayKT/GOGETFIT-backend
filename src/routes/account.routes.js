import { Router } from 'express';

import { getDeletionEligibility, getDeletionStatus, postAccountDeletion } from '../controllers/account-deletion.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { rateLimit } from '../middleware/rate-limit.middleware.js';

/**
 * The signed-in account itself. Self-service deletion: the account is always
 * the token's - no route here takes a user id.
 */
const router = Router();

const MINUTE = 60 * 1000;
const deleteLimit = rateLimit({ limit: 5, windowMs: 60 * MINUTE, keys: (req) => [`account-delete:${req.user._id}`, `account-delete:ip:${req.ip}`] });
const statusLimit = rateLimit({ limit: 60, windowMs: MINUTE, keys: (req) => [`account-delete-status:ip:${req.ip}`] });

router.get('/deletion-eligibility', requireAuth, getDeletionEligibility);
router.post('/delete', requireAuth, deleteLimit, postAccountDeletion);
// The account's token no longer works once deletion starts: the app polls
// with the unguessable statusToken the 503 response gave it.
router.get('/deletion-status/:token', statusLimit, getDeletionStatus);

export default router;
