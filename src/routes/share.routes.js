import { Router } from 'express';

import { requireAuth } from '../middleware/auth.middleware.js';
import { rateLimit } from '../middleware/rate-limit.middleware.js';
import { recordShareEvent, validateShareEvent } from '../services/share-event.service.js';

/** /api/shares - a signed-in member reports how a share-button tap ended. */
const router = Router();

router.use(requireAuth);

const shareLimit = rateLimit({ limit: 60, windowMs: 60 * 1000, keys: (req) => [`shares:${req.user._id}`] });

router.post('/', shareLimit, async (req, res, next) => {
  try {
    await recordShareEvent(req.user, validateShareEvent(req.body));
    res.status(201).json({ success: true, data: {} });
  } catch (error) {
    next(error);
  }
});

export default router;
