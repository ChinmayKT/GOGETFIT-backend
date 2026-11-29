import mongoose from 'mongoose';

/**
 * Logged-out tokens from before sessions existed (no `sid` claim). Each is
 * kept, by its SHA-256 hash only, until the moment it would have expired
 * anyway; MongoDB's TTL index then removes it. Tokens issued now carry a
 * session and are revoked through AuthSession instead.
 */
const revokedTokenSchema = new mongoose.Schema(
  {
    _id: { type: String },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'revoked_tokens', versionKey: false },
);

revokedTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.models.RevokedToken || mongoose.model('RevokedToken', revokedTokenSchema);
