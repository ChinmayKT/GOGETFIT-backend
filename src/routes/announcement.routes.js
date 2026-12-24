import { Router } from 'express';

import { getActiveAnnouncements, postAnnouncementEvent } from '../controllers/announcement.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { rateLimit } from '../middleware/rate-limit.middleware.js';

/** /api/announcements - what a signed-in member should see now, and what they did with it. */
const router = Router();

router.use(requireAuth);

const eventLimit = rateLimit({ limit: 60, windowMs: 60 * 1000, keys: (req) => [`announcement-events:${req.user._id}`] });

router.get('/active', getActiveAnnouncements);
router.post('/:id/events', eventLimit, postAnnouncementEvent);

export default router;
