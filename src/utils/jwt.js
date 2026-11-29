import jwt from 'jsonwebtoken';

import env from '../config/env.js';
import { ERROR_CODES, unauthorized } from './errors.js';

/**
 * A token for one session (one signed-in device).
 *
 * The subject is always the MongoDB _id - never a legacy user_id - and `sid`
 * names the session it belongs to. App tokens carry no `exp`: they stay valid
 * until that session is logged out or the account stops being active.
 * [expiresIn] is given only for Admin Portal tokens.
 */
export const signUserToken = (user, sessionId, { expiresIn } = {}) =>
  jwt.sign(
    { sub: String(user._id), type: 'user', sid: String(sessionId) },
    env.jwt.secret,
    expiresIn ? { expiresIn } : undefined,
  );

/**
 * Verifies the signature (and `exp`, when the token has one). A token with
 * no session must carry an `exp`: tokens from before sessions existed always
 * did, so a session-less token that never expires was never issued here.
 */
export const verifyUserToken = (token) => {
  let payload;
  try {
    payload = jwt.verify(token, env.jwt.secret);
  } catch {
    throw unauthorized(ERROR_CODES.TOKEN_INVALID, 'Invalid or expired token');
  }
  if (payload.type !== 'user') {
    throw unauthorized(ERROR_CODES.TOKEN_INVALID, 'Token is not a user token');
  }
  if (!payload.sid && typeof payload.exp !== 'number') {
    throw unauthorized(ERROR_CODES.TOKEN_INVALID, 'Invalid or expired token');
  }
  return payload;
};
