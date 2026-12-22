import AuthSession from '../models/auth-session.model.js';
import UserActivityDay, { ACTIVITY_RETENTION_DAYS, APP_PLATFORMS } from '../models/user-activity-day.model.js';
import { businessDayOf, startOfBusinessDay } from '../utils/business-date.js';
import { now } from '../utils/clock.js';
import { runJob } from '../logging/index.js';

/**
 * App activity for App Analytics (DAU / WAU / MAU) - recorded from the app's
 * own authenticated requests (requireAuth) and its OTP login. There is no
 * activity endpoint: the app makes no extra call.
 *
 * Which requests count: an app session (or a pre-session app token). Admin
 * Portal sessions never do, so reading analytics is not app activity, and
 * unauthenticated requests never reach this.
 *
 * Writes: at most one per user, per IST day, per platform, per process - an
 * in-memory guard (cleared when the day changes, so it holds at most one day
 * of user ids). The guard is only an optimisation: the row is an atomic
 * upsert on the unique (userId, day) index, so several instances or
 * concurrent requests still make exactly one row. A failed write is logged,
 * removed from the guard (the next request retries) and never touches the
 * request that triggered it.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** 'android' / 'ios', or null for anything else (case and spaces ignored). */
export const appPlatformOf = (value) => {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  return APP_PLATFORMS.includes(v) ? v : null;
};

/** The X-App-Platform header the app sends on every request, validated. */
export const headerPlatformOf = (req) => appPlatformOf(req.get?.('x-app-platform'));

const guard = { day: null, seen: new Map() };

/** Test seam: forget what this process has already written. */
export const resetActivityGuard = () => {
  guard.day = null;
  guard.seen = new Map();
};

const expiresAtFor = (day) => new Date(startOfBusinessDay(day).getTime() + ACTIVITY_RETENTION_DAYS * DAY_MS);

const writeDay = async (userId, day, platform) => {
  const filter = { userId, day };
  const add = platform ? { $addToSet: { platforms: platform } } : {};
  try {
    await UserActivityDay.updateOne(filter, { $setOnInsert: { expiresAt: expiresAtFor(day) }, ...add }, { upsert: true });
  } catch (error) {
    // Two upserts raced to insert the same (userId, day): the other one won,
    // the row exists - only the platform may still need adding.
    if (error?.code !== 11000) throw error;
    if (platform) await UserActivityDay.updateOne(filter, add);
  }
};

/**
 * Marks [userId] active today (IST) on [platform] (null when not known).
 * Returns the background write's promise, or null when this process already
 * wrote it today. Never throws and never rejects.
 */
export const recordAppActivity = (userId, platform = null, { adoptSessionId = null, at = now() } = {}) => {
  const day = businessDayOf(at);
  if (guard.day !== day) {
    guard.day = day;
    guard.seen = new Map();
  }
  const key = String(userId);
  const tag = platform ?? '';
  let seen = guard.seen.get(key);
  // Already written today with this platform - or with any, when this one adds nothing.
  if (seen && (seen.has(tag) || (tag === '' && seen.size > 0))) return null;
  if (!seen) guard.seen.set(key, (seen = new Set()));
  seen.add(tag);

  return runJob(
    'APP_ACTIVITY_RECORD',
    async () => {
      try {
        await writeDay(userId, day, platform);
        // A session opened before the app named its platform takes the first
        // valid one it sends; a platform set at login is never replaced.
        if (adoptSessionId && platform) await AuthSession.updateOne({ _id: adoptSessionId, platform: null }, { $set: { platform } });
      } catch (error) {
        seen.delete(tag);
        throw error;
      }
      return { processed: 1 };
    },
    { ids: { userId: key, day } },
  );
};

/**
 * From requireAuth, once the user and session are known. App sessions only.
 * The platform is the session's (named at login); a session without one may
 * take the app's validated X-App-Platform header. Never throws.
 */
export const noteAppRequest = (req) => {
  try {
    const auth = req.auth;
    if (!req.user || !(auth?.legacy || auth?.session?.kind === 'app')) return null;
    const known = auth.session?.platform ?? null;
    const platform = known ?? headerPlatformOf(req);
    return recordAppActivity(req.user._id, platform, { adoptSessionId: !known && platform ? auth.sessionId : null });
  } catch {
    return null;
  }
};
