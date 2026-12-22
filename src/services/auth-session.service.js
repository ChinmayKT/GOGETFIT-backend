import { createHash } from 'node:crypto';

import mongoose from 'mongoose';

import env from '../config/env.js';
import logger from '../config/logger.js';
import AuthSession from '../models/auth-session.model.js';
import RevokedToken from '../models/revoked-token.model.js';
import User from '../models/user.model.js';
import { ROLE_COACH, hasRole } from '../constants/roles.js';
import { AppError, ERROR_CODES, unauthorized } from '../utils/errors.js';
import { signUserToken, verifyUserToken } from '../utils/jwt.js';
import { runJob, traced } from '../logging/index.js';

/**
 * Device sessions. Every login opens one and hands back its token:
 *
 *   app, customer (OTP)  ONE device per account. The user's
 *         `activeAppSessionId` names the only app session that may be used;
 *         each OTP login replaces it in one atomic write, so the previous
 *         phone is refused (401 SESSION_REVOKED, SIGNED_IN_ELSEWHERE) on its
 *         next request. No expiry: valid until logout, another login, or the
 *         account is blocked / deactivated.
 *   app, coach (OTP)     any number of phones, each its own session: a new
 *         login never touches the others, logout ends only that phone, and
 *         the pointer is neither set nor read. No expiry. "Coach" is the
 *         account's role NOW (checked on every request from the user already
 *         loaded), so a role change applies at once.
 *   admin (password - Admin Portal)      any number of browsers, each with
 *         its own expiry (ADMIN_JWT_EXPIRES_IN, default 30d), revoked one by
 *         one on logout.
 *
 * The user's pointer is the single source of truth for app sessions: the
 * session record's revokedAt / revokedReason are audit history (and the
 * reason shown), never what decides access - so two logins racing can never
 * leave zero valid sessions, and the last pointer write wins.
 *
 * Tokens from before sessions (no `sid`, 30-day `exp`) still work until they
 * expire - but only until the account's first app session (OTP login or
 * exchange); from then on they are refused, even after that session logs out.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const SESSION_REVOKED_REASONS = {
  SIGNED_IN_ELSEWHERE: 'SIGNED_IN_ELSEWHERE',
  LOGGED_OUT: 'LOGGED_OUT',
};

const tokenHash = (token) => createHash('sha256').update(token).digest('hex');

const sessionRevoked = (reason) =>
  new AppError(
    401,
    ERROR_CODES.SESSION_REVOKED,
    reason === SESSION_REVOKED_REASONS.SIGNED_IN_ELSEWHERE
      ? 'This account was signed in on another device'
      : 'This session has been logged out',
    { reason },
  );

const tokenInvalid = () => unauthorized(ERROR_CODES.TOKEN_INVALID, 'Invalid or expired token');

/** Coaches may use any number of phones; everyone else one. */
export const isMultiDeviceAccount = (user) => hasRole(user, ROLE_COACH);

/**
 * Opens a session for [user] and returns its token. A customer's app session
 * becomes the account's only app session: the user's pointer is moved to it
 * in one atomic update (the last login to write it wins), and the replaced
 * sessions are marked for the record. A coach's is simply added.
 */
const openSessionImpl = async (user, { kind = 'app', userAgent = null, platform = null } = {}) => {
  // The _id is MongoDB's ObjectId, unguessable on its own and further bound
  // into a token only the server can sign.
  const session = await AuthSession.create({
    userId: user._id,
    kind,
    userAgent: userAgent ? String(userAgent).slice(0, 300) : null,
    platform: kind === 'app' ? platform : null,
    lastUsedAt: new Date(),
  });
  const token = signUserToken(user, session._id, kind === 'admin' ? { expiresIn: env.jwt.adminExpiresIn } : {});

  if (kind === 'app' && !isMultiDeviceAccount(user)) {
    await User.updateOne({ _id: user._id }, { $set: { activeAppSessionId: session._id } });
    // Audit only (the pointer already decides): the other open app sessions
    // were replaced by this login.
    // Background job (own correlation id, keeps this request's id); a failure
    // is logged with its stack and never affects the login.
    runJob(
      'MARK_REPLACED_SESSIONS',
      async () => {
        const res = await AuthSession.updateMany(
          { userId: user._id, kind: 'app', revokedAt: null, _id: { $ne: session._id } },
          { $set: { revokedAt: new Date(), revokedReason: SESSION_REVOKED_REASONS.SIGNED_IN_ELSEWHERE } },
        );
        return { processed: res.modifiedCount };
      },
      { ids: { userId: String(user._id), keptSessionId: String(session._id) } },
    );
  }
  return { token, sessionId: String(session._id) };
};

/**
 * Step 1 (before the user is loaded): the token's signature and expiry, and
 * its session record. Throws 401 TOKEN_INVALID for anything forged, expired
 * or foreign; a logged-out admin session, or a logged-out pre-session token,
 * is 401 SESSION_REVOKED.
 */
export const authenticateToken = async (token, now = new Date()) => {
  const payload = verifyUserToken(token);

  if (!payload.sid) {
    // Pre-session tokens retire for good once the account has had any app
    // session (OTP login or exchange) - not only while the pointer is set,
    // or logging out the new phone (pointer back to null) would revive an
    // old phone's 30-day token.
    const [revoked, superseded] = await Promise.all([
      RevokedToken.exists({ _id: tokenHash(token) }),
      mongoose.isValidObjectId(payload.sub) ? AuthSession.exists({ userId: payload.sub, kind: 'app' }) : null,
    ]);
    if (revoked) throw sessionRevoked(SESSION_REVOKED_REASONS.LOGGED_OUT);
    // Whether that retires it depends on the account (coach or not), decided
    // in assertSessionActive once the user is loaded.
    return { payload, session: null, sessionId: null, legacy: true, superseded: Boolean(superseded) };
  }

  const session = mongoose.isValidObjectId(payload.sid) ? await AuthSession.findById(payload.sid).lean() : null;
  if (!session || String(session.userId) !== String(payload.sub)) throw tokenInvalid();
  // Admin sessions are revoked one by one; app sessions are decided in
  // assertSessionActive (the pointer for customers, revokedAt for coaches).
  if (session.kind === 'admin' && session.revokedAt) throw sessionRevoked(SESSION_REVOKED_REASONS.LOGGED_OUT);

  // "Last seen" for support, written at most once a day - never a write per request.
  if (!session.lastUsedAt || now - new Date(session.lastUsedAt) > DAY_MS) {
    runJob(
      'SESSION_LAST_USED_UPDATE',
      async () => {
        const res = await AuthSession.updateOne({ _id: session._id }, { $set: { lastUsedAt: now } });
        return { processed: res.modifiedCount };
      },
      { ids: { sessionId: String(session._id) } },
    );
  }
  return { payload, session, sessionId: String(session._id), legacy: false };
};

/**
 * Step 2 (with the user requireAuth already loaded - no extra query).
 *
 * Customer: one app device. An app session must be the user's active one; a
 * pre-session token is accepted only until the account's first app session
 * (so an old phone cannot come back after another one signs in).
 *
 * Coach: every app session stands alone - valid until that phone logs out.
 * A pre-session token is valid until its own expiry unless logged out.
 *
 * Blocked / inactive accounts never get here (requireAuth refuses them).
 */
export const assertSessionActive = (user, auth) => {
  const multiDevice = isMultiDeviceAccount(user);

  if (auth.legacy) {
    if (!multiDevice && (auth.superseded || user.activeAppSessionId)) {
      throw sessionRevoked(SESSION_REVOKED_REASONS.SIGNED_IN_ELSEWHERE);
    }
    return;
  }
  if (auth.session.kind !== 'app') return;

  if (multiDevice) {
    if (auth.session.revokedAt) {
      throw sessionRevoked(auth.session.revokedReason ?? SESSION_REVOKED_REASONS.LOGGED_OUT);
    }
    return;
  }

  const active = user.activeAppSessionId ? String(user.activeAppSessionId) : null;
  if (active === auth.sessionId) return;

  const reason =
    auth.session.revokedReason === SESSION_REVOKED_REASONS.LOGGED_OUT
      ? SESSION_REVOKED_REASONS.LOGGED_OUT
      : active
        ? SESSION_REVOKED_REASONS.SIGNED_IN_ELSEWHERE
        : SESSION_REVOKED_REASONS.LOGGED_OUT;
  throw sessionRevoked(reason);
};

/**
 * Logout: ends the session [auth] (requireAuth's req.auth) belongs to. For
 * the app it also clears the account's pointer - only if it still names this
 * session, so a stale device can never sign out a newer one. Safe to repeat.
 */
const revokeCurrentSessionImpl = async (auth, now = new Date()) => {
  if (auth.sessionId) {
    await AuthSession.updateOne(
      { _id: auth.sessionId, revokedAt: null },
      { $set: { revokedAt: now, revokedReason: SESSION_REVOKED_REASONS.LOGGED_OUT } },
    );
    if (auth.session?.kind === 'app') {
      await User.updateOne(
        { _id: auth.payload.sub, activeAppSessionId: auth.sessionId },
        { $set: { activeAppSessionId: null } },
      );
    }
    return;
  }
  const expiresAt = new Date((auth.payload.exp ?? Math.floor(now.getTime() / 1000)) * 1000);
  await RevokedToken.updateOne({ _id: tokenHash(auth.token) }, { $setOnInsert: { expiresAt } }, { upsert: true });
};

/**
 * A device holding a token from before sessions swaps it for a session token
 * (no expiry) that becomes the account's active app session. Reached only
 * while the account has no active app session (requireAuth refuses a
 * pre-session token otherwise). A session token has nothing to swap.
 */
const upgradeLegacySessionImpl = async (user, auth, { userAgent = null, platform = null } = {}) => {
  if (!auth.legacy) return { token: null };
  const { token } = await openSession(user, { kind: 'app', userAgent, platform });
  await revokeCurrentSession(auth);
  return { token };
};

// Execution logging: start / completion / failure of these operations, tied to the request.
export const openSession = traced('authSession.openSession', openSessionImpl, { describe: (user, opts) => ({ userId: String(user?._id), kind: opts?.kind ?? 'app' }) });
export const revokeCurrentSession = traced('authSession.revokeCurrentSession', revokeCurrentSessionImpl, { event: 'LOGOUT', describe: (auth) => ({ sessionId: auth?.sessionId ?? null, legacy: Boolean(auth?.legacy) }) });
export const upgradeLegacySession = traced('authSession.upgradeLegacySession', upgradeLegacySessionImpl, { event: 'SESSION_UPGRADE', describe: (user) => ({ userId: String(user?._id) }) });
