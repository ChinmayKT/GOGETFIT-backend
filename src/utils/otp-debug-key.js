import crypto from 'node:crypto';

/**
 * Internal-testing OTP reveal: true only when OTP_DEBUG_KEY is configured and
 * the request's X-Otp-Debug-Key header matches it exactly. Lets in-house
 * builds see the code (as devOtp) on servers where OTP_DEBUG is not allowed.
 *
 * ponytail: stopgap until WhatsApp delivery ships; unset OTP_DEBUG_KEY then.
 */
export const otpDebugKeyMatches = (provided, expected) => {
  if (!expected || typeof provided !== 'string' || provided.length === 0) return false;
  const hash = (s) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(hash(provided), hash(expected));
};
