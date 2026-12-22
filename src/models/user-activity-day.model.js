import mongoose from 'mongoose';

/** The app platforms an activity day can name. */
export const APP_PLATFORMS = ['android', 'ios'];

/**
 * Days of retention. The App Analytics MAU chart needs 30 points, each a
 * rolling 30-day window, so 59 days of history; a few days' buffer on top.
 * TTL deletion is asynchronous (MongoDB's monitor runs about once a minute),
 * so a row may outlive its expiresAt briefly - queries always filter by day.
 */
export const ACTIVITY_RETENTION_DAYS = 62;

/**
 * One row per app user per IST business day on which they used the app -
 * the only input to App Analytics' DAU / WAU / MAU. Aggregate-supporting
 * and short-lived: no request detail, no times beyond the day, no device
 * data; rows expire after ACTIVITY_RETENTION_DAYS.
 *
 * Written by app-activity.service (from requireAuth and OTP login) with an
 * atomic upsert on the unique (userId, day) key, so concurrent requests and
 * several backend instances still produce exactly one row.
 */
const userActivityDaySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    /** yyyy-mm-dd in the business timezone (Asia/Kolkata). */
    day: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    /** The platforms the user was seen on that day; empty when not known (an older app). */
    platforms: { type: [{ type: String, enum: APP_PLATFORMS }], default: [] },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false, collection: 'user_activity_days' },
);

/** One row per user per day - the dedup key every write upserts on. */
userActivityDaySchema.index({ userId: 1, day: 1 }, { unique: true, name: 'uniq_user_day' });
/** App Analytics reads a range of days. */
userActivityDaySchema.index({ day: 1 }, { name: 'activity_day' });
/** Retention. */
userActivityDaySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'activity_ttl' });

export const UserActivityDay = mongoose.models.UserActivityDay || mongoose.model('UserActivityDay', userActivityDaySchema);
export default UserActivityDay;
