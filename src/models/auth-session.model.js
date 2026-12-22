import mongoose from 'mongoose';

/**
 * One signed-in device: created at each login (OTP for the app, password for
 * the Admin Portal) and named by its token's `sid` claim.
 *
 * App sessions (customers and coaches) do not expire, and an account has one
 * at a time: User.activeAppSessionId names it, and each OTP login replaces it.
 * Admin Portal sessions are independent, any number per account.
 */
const authSessionSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    /** 'app' (OTP login) or 'admin' (Admin Portal login). */
    kind: { type: String, enum: ['app', 'admin'], required: true },
    /**
     * When and why this session ended: LOGGED_OUT, or SIGNED_IN_ELSEWHERE
     * (another phone's OTP login replaced it). For app sessions this is audit
     * history - the user's activeAppSessionId decides access.
     */
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, enum: ['LOGGED_OUT', 'SIGNED_IN_ELSEWHERE', null], default: null },
    /** Last request seen, updated at most once a day (not on every call). */
    lastUsedAt: { type: Date, default: null },
    /** What the device said it was at login - for support only, never trusted. */
    userAgent: { type: String, default: null, maxlength: 300 },
    /**
     * App sessions: the platform the app named at login (or, for a session
     * opened before the app sent one, the first time it did). Null when not
     * known. Attributes App Analytics activity; never used for access.
     */
    platform: { type: String, enum: ['android', 'ios', null], default: null },
  },
  { timestamps: true, collection: 'auth_sessions' },
);

export default mongoose.models.AuthSession || mongoose.model('AuthSession', authSessionSchema);
