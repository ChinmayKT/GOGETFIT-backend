import { revokeCurrentSession, upgradeLegacySession } from '../services/auth-session.service.js';
import { requestOtp, verifyOtpAndLogin } from '../services/auth.service.js';
import env from '../config/env.js';
import { otpDebugKeyMatches } from '../utils/otp-debug-key.js';
import { validateRequestOtp, validateVerifyOtp } from '../validators/auth.validator.js';

export const postRequestOtp = async (req, res, next) => {
  try {
    const { phone, countryIso } = validateRequestOtp(req.body);
    const result = await requestOtp(phone, countryIso, {
      ip: req.ip,
      revealCode: otpDebugKeyMatches(req.get('x-otp-debug-key'), env.otp.debugKey),
    });

    const body = {
      success: true,
      message: 'OTP sent',
      data: {
        phone: result.phone,
        e164: result.e164,
        formatted: result.formatted,
        isNewUser: result.isNewUser,
        expiresAt: result.expiresAt.toISOString(),
      },
    };

    if (result.devOtp !== undefined) body.data.devOtp = result.devOtp;

    res.status(200).json(body);
  } catch (error) {
    next(error);
  }
};

export const postVerifyOtp = async (req, res, next) => {
  try {
    const { phone, otp, countryIso } = validateVerifyOtp(req.body);
    const result = await verifyOtpAndLogin(phone, otp, countryIso, { userAgent: req.get('user-agent') });

    res.status(result.isNewUser ? 201 : 200).json({
      success: true,
      message: result.isNewUser ? 'Account created' : 'Logged in',
      data: { token: result.token, isNewUser: result.isNewUser, user: result.user },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/auth/logout - ends THIS device's session: its token gets 401
 * SESSION_REVOKED from now on. The member's other devices stay signed in.
 */
export const postLogout = async (req, res, next) => {
  try {
    await revokeCurrentSession(req.auth);
    res.status(200).json({ success: true, message: 'Logged out' });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/auth/session - swaps a token from before sessions (30-day expiry)
 * for a session token with no expiry; `token` is null when the current token
 * is already a session token. The old token stops working at once.
 */
export const postUpgradeSession = async (req, res, next) => {
  try {
    const { token } = await upgradeLegacySession(req.user, req.auth, { userAgent: req.get('user-agent') });
    res.status(200).json({ success: true, data: { token } });
  } catch (error) {
    next(error);
  }
};
