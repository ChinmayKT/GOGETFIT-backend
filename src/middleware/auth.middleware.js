import { hasAnyRole } from '../constants/roles.js';
import { ERROR_CODES, forbidden, unauthorized } from '../utils/errors.js';
import { assertSessionActive, authenticateToken } from '../services/auth-session.service.js';
import { findById } from '../services/user.service.js';
import { noteAuthFailed, noteAuthenticated } from '../logging/index.js';
import { noteAppRequest } from '../services/app-activity.service.js';
import { applyRequestTimezone } from '../services/user-timezone.service.js';

export const requireAuth = async (req, res, next) => {
  try {
    const header = req.get('authorization') || '';
    const [scheme, token] = header.split(' ');

    if (scheme !== 'Bearer' || !token) {
      throw unauthorized(ERROR_CODES.UNAUTHORIZED, 'Bearer token required');
    }

    // Signature, expiry (admin and older tokens) and the device session: a
    // logged-out session is refused here with 401 SESSION_REVOKED.
    const auth = await authenticateToken(token);
    // The subject is a Mongo _id; legacy ids are never accepted here.
    const user = await findById(auth.payload.sub);

    if (!user) {
      throw unauthorized(ERROR_CODES.UNAUTHORIZED, 'User no longer exists');
    }
    if (user.status !== 'active') {
      throw unauthorized(ERROR_CODES.UNAUTHORIZED, 'Account is not active');
    }

    // One app device per account: the token's session must be the user's
    // active one (401 SESSION_REVOKED, reason SIGNED_IN_ELSEWHERE / LOGGED_OUT).
    assertSessionActive(user, auth);

    req.user = user;
    // This request's session, for logout (only this device's).
    req.auth = { ...auth, token };
    noteAuthenticated(req);
    // App Analytics: today's activity for an app session - in the background,
    // at most one write per user per day; never delays or fails this request.
    noteAppRequest(req);
    // The member's timezone (X-Timezone, validated) and today: req.timezone,
    // req.userToday, and the X-User-Timezone / X-User-Today response headers.
    applyRequestTimezone(req, res);
    next();
  } catch (error) {
    noteAuthFailed(req, error);
    next(error);
  }
};

/**
 * Role gate. Must run AFTER requireAuth, which is what puts the MongoDB
 * document on req.user.
 *
 * The authority is that stored document - never a role supplied by the client
 * in a header, body, query string or JWT claim. The token carries only a
 * subject id for exactly this reason: roles revoked in the database take effect
 * on the very next request, without waiting for a token to expire.
 *
 * Returns 403 (authenticated, not permitted), distinct from requireAuth's 401.
 */
export const requireRole =
  (...roles) =>
  (req, res, next) => {
    if (!req.user) {
      next(unauthorized(ERROR_CODES.UNAUTHORIZED, 'Authentication required'));
      return;
    }
    if (!hasAnyRole(req.user, roles)) {
      // Deliberately does not name the missing role or echo what the caller has.
      next(forbidden(ERROR_CODES.FORBIDDEN, 'Insufficient permissions'));
      return;
    }
    next();
  };
