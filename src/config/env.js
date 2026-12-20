import path from 'node:path';

// Loads .env or .env.production (see load-env.js) before any value is read.
import { BACKEND_ROOT } from './load-env.js';

const bool = (value, fallback) => {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
};

const int = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

/**
 * What server.listen() receives. A number is a TCP port; anything else is kept
 * as-is because IIS/iisnode (Plesk on Windows) hands the app a named pipe such
 * as \\.\pipe\<id> in PORT and only forwards requests to that pipe.
 */
export const resolvePort = (value, fallback = 3000) => {
  const raw = (value ?? '').trim();
  if (!raw) return fallback;
  return /^\d+$/.test(raw) ? Number(raw) : raw;
};

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isProduction: process.env.NODE_ENV === 'production',
  port: resolvePort(process.env.PORT),

  mongoUri: process.env.MONGODB_URI,

  // Browser origins (the Admin Portal) allowed to call the API with CORS,
  // comma-separated exact origins, e.g. http://13.233.157.200:4173. The local
  // Vite dev/preview origins are added automatically outside production.
  corsAllowedOrigins: process.env.CORS_ALLOWED_ORIGINS || '',

  jwt: {
    secret: process.env.JWT_SECRET,
    // App (OTP) tokens never expire: a session lasts until that device logs
    // out or the account is blocked. Only Admin Portal tokens expire - set
    // by ADMIN_JWT_EXPIRES_IN, else the old JWT_EXPIRES_IN, else 30 days.
    adminExpiresIn: process.env.ADMIN_JWT_EXPIRES_IN || process.env.JWT_EXPIRES_IN || '30d',
  },

  otp: {
    hashSecret: process.env.OTP_HASH_SECRET,
    ttlSeconds: int(process.env.OTP_TTL_SECONDS, 300),
    maxAttempts: int(process.env.OTP_MAX_ATTEMPTS, 5),
    debug: bool(process.env.OTP_DEBUG, false),
    // Internal testing until WhatsApp delivery: requests carrying this key in
    // X-Otp-Debug-Key get the code back as devOtp, production included.
    debugKey: process.env.OTP_DEBUG_KEY || '',
    // Requests charged per phone per UTC calendar day.
    dailyLimit: int(process.env.OTP_DAILY_LIMIT, 3),
    resendCooldownSeconds: int(process.env.OTP_RESEND_COOLDOWN_SECONDS, 60),
    ipHourlyLimit: int(process.env.OTP_IP_HOURLY_LIMIT, 20),
    // 'log' (send nothing; development). Phase 3 adds the WhatsApp provider.
    delivery: process.env.OTP_DELIVERY || 'log',
    deliveryTimeoutMs: int(process.env.OTP_DELIVERY_TIMEOUT_MS, 10000),
  },

  // Express 'trust proxy': set (e.g. 1) when the API sits behind a reverse
  // proxy / load balancer, so req.ip is the client and not the proxy -
  // otherwise every member shares one OTP IP limit.
  trustProxy: (() => {
    const v = process.env.TRUST_PROXY;
    if (v === undefined || v === '' || v === 'false') return false;
    if (v === 'true') return true;
    return /^\d+$/.test(v) ? Number(v) : v;
  })(),

  // The calendar day coupons (and other date-only rules) are judged in.
  businessTimezone: process.env.BUSINESS_TIMEZONE || 'Asia/Kolkata',

  storage: {
    // Only the local-filesystem driver exists; see src/services/storage.
    driver: process.env.STORAGE_DRIVER || 'local',
    // Resolved against the backend folder, not the working directory: iisnode
    // (Plesk on Windows) starts the app with src\ as its working directory.
    localRoot: path.resolve(BACKEND_ROOT, process.env.STORAGE_LOCAL_ROOT || 'uploads'),
    publicPath: process.env.STORAGE_PUBLIC_PATH || '/uploads',
    // Absolute base the app prefixes onto stored file URLs. On the Android
    // emulator the host is reachable at 10.0.2.2, so this is configurable.
    publicBaseUrl: process.env.STORAGE_PUBLIC_BASE_URL || 'http://10.0.2.2:3000',
    maxUploadBytes: int(process.env.MAX_UPLOAD_BYTES, 5 * 1024 * 1024),
    // Workout videos are far larger than an avatar; the legacy files run to 7 MB.
    maxVideoUploadBytes: int(process.env.MAX_VIDEO_UPLOAD_BYTES, 50 * 1024 * 1024),
  },

  // Feed capabilities. Members may publish only once this is switched on; the
  // backend refuses their posts until then, whatever the app shows.
  feed: {
    memberPublishing: bool(process.env.FEED_MEMBER_PUBLISHING, false),
  },

  /**
   * TALKS - curated GOGETFIT YouTube videos (links + metadata from YouTube's
   * public oEmbed endpoint; no API key, nothing hosted here).
   */
  talks: {
    /** Engagement writes (Hi-Fi, Save, events) per user per minute. */
    engagementRateLimit: int(process.env.TALKS_ENGAGEMENT_RATE_LIMIT, 120),
  },

  // Brand Ambassador programme policy. Each ambassador's discount and
  // commission are copied onto their record at registration, so changing these
  // affects new ambassadors only - never an existing code or a past referral.
  ambassador: {
    discountPercent: int(process.env.AMBASSADOR_DISCOUNT_PERCENT, 5),
    // The rate a new ambassador starts on, within the published range.
    commissionPercent: int(process.env.AMBASSADOR_COMMISSION_PERCENT, 5),
    commissionMinPercent: int(process.env.AMBASSADOR_COMMISSION_MIN_PERCENT, 5),
    commissionMaxPercent: int(process.env.AMBASSADOR_COMMISSION_MAX_PERCENT, 10),
    tdsPercent: int(process.env.AMBASSADOR_TDS_PERCENT, 10),
    payoutDay: int(process.env.AMBASSADOR_PAYOUT_DAY, 7),
  },

  // Business switch from spec section 12: migration-only vs. open registration.
  allowNewRegistrations: bool(process.env.ALLOW_NEW_REGISTRATIONS, true),

  phone: {
    defaultCountryCode: process.env.DEFAULT_COUNTRY_CODE || '91',
    // The country a bare national number is read in (old app versions).
    defaultCountryIso: process.env.DEFAULT_COUNTRY_ISO || 'IN',
    nationalNumberLength: int(process.env.NATIONAL_NUMBER_LENGTH, 10),
  },

  /**
   * Admin Portal password login. Separate from the mobile phone+OTP flow:
   * ordinary members have no password and cannot use this path.
   */
  adminAuth: {
    /**
     * Consecutive failed attempts before the account itself is locked. This is
     * per-account and survives a restart (it lives on the user document),
     * unlike the request rate limiter which is per-process.
     */
    maxFailedAttempts: int(process.env.ADMIN_MAX_FAILED_ATTEMPTS, 5),
    lockoutMinutes: int(process.env.ADMIN_LOCKOUT_MINUTES, 15),
    /** Request-level throttle on the login endpoint. */
    rateLimit: {
      limit: int(process.env.ADMIN_LOGIN_RATE_LIMIT, 10),
      windowMs: int(process.env.ADMIN_LOGIN_RATE_WINDOW_SECONDS, 300) * 1000,
    },
    /**
     * Required by the provisioning script before it will grant the admin role
     * or set a password. Read only by that script - the API never uses it, so a
     * running server cannot be talked into provisioning anyone.
     */
    bootstrapSecret: process.env.ADMIN_BOOTSTRAP_SECRET || null,
  },
};

// Runtime secrets required by the API process. Migration-only variables are
// validated separately so the API never needs MariaDB credentials.
export const assertRuntimeEnv = () => {
  const missing = [];
  if (!env.mongoUri) missing.push('MONGODB_URI');
  if (!env.jwt.secret) missing.push('JWT_SECRET');
  if (!env.otp.hashSecret) missing.push('OTP_HASH_SECRET');

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}. Set them in your .env file.`,
    );
  }

  if (env.otp.debugKey && env.otp.debugKey.length < 32) {
    throw new Error('OTP_DEBUG_KEY must be at least 32 characters.');
  }

  if (env.isProduction && env.otp.debug) {
    throw new Error('OTP_DEBUG must never be enabled in production.');
  }
};

export default env;
