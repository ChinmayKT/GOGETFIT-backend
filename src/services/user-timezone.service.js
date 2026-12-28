import logger from '../config/logger.js';
import User from '../models/user.model.js';
import {
  DEFAULT_USER_TIMEZONE,
  nextUserMidnight,
  normalizeTimezone,
  userTimezoneOf,
  userToday,
} from '../utils/user-timezone.js';

/**
 * The app reports the device's IANA zone on every request (X-Timezone). This
 * keeps users.timezone in step with it under one policy:
 *
 *  1. Invalid, missing or offset-style values are ignored - the stored zone
 *     (or Asia/Kolkata) stays. A request is never refused over its header.
 *  2. The FIRST valid zone for an account applies at once (nothing to protect:
 *     the account has no zone-dependent history beyond the IST default).
 *  3. A later, different zone is recorded as pending and takes over at the
 *     member's next local midnight in the zone that governs them now - so a
 *     day already started is never cut short or reopened. Reporting the
 *     current zone again cancels a pending change (a short trip, or a flaky
 *     detector). Only the newest pending zone is kept.
 *  4. Day-keyed writes additionally never go back to an earlier day key than
 *     one already used (dayNotBefore) - see daily-limit services.
 *
 * Together: at most one zone change per local day, never an extra day of
 * Intake / Daily Update submissions or coins, and real travel just works from
 * the next local day. The header is context only - never identity or
 * authorization: it can only change the authenticated user's own document.
 */

export const TIMEZONE_HEADER = 'x-timezone';

/** The request's validated X-Timezone, or null. */
export const timezoneFromRequest = (req) => normalizeTimezone(req?.get?.(TIMEZONE_HEADER) ?? req?.headers?.[TIMEZONE_HEADER]);

/**
 * What [reported] means for [user] at [now]: the $set/$unset to persist (null
 * when nothing changes) and the user fields to apply in memory now.
 * Pure - unit-tested on its own.
 */
export const planTimezoneUpdate = (user, reported, now = new Date()) => {
  const tz = normalizeTimezone(reported);
  const stored = normalizeTimezone(user?.timezone);
  const pending = user?.timezonePending ?? null;
  const pendingDue = pending?.effectiveAt && new Date(pending.effectiveAt).getTime() <= now.getTime();

  // A due pending change is promoted first, whatever this request reports.
  let current = stored;
  const set = {};
  const unset = {};
  if (pending && pendingDue && normalizeTimezone(pending.timezone)) {
    current = normalizeTimezone(pending.timezone);
    set.timezone = current;
    set.timezoneSource = 'device';
    set.timezoneUpdatedAt = now;
    unset.timezonePending = '';
  } else if (pending && pendingDue) {
    // A due pending change holding an unusable zone can never be promoted:
    // drop it, or it would sit there (and skip rule 3's cancel) forever.
    unset.timezonePending = '';
  }
  const stillPending = pending && !pendingDue ? pending : null;

  if (tz) {
    if (!current || user?.timezoneSource !== 'device') {
      if (!(current === tz && user?.timezoneSource === 'device')) {
        // Rule 2: first report applies at once.
        set.timezone = tz;
        set.timezoneSource = 'device';
        set.timezoneUpdatedAt = now;
        if (stillPending) unset.timezonePending = '';
      }
    } else if (tz === current) {
      // Rule 3: reporting the governing zone again cancels a pending change.
      if (stillPending) unset.timezonePending = '';
    } else if (!stillPending || stillPending.timezone !== tz) {
      set.timezonePending = { timezone: tz, effectiveAt: nextUserMidnight(now, current) };
    }
  }

  const hasSet = Object.keys(set).length > 0;
  const hasUnset = Object.keys(unset).length > 0;
  if (!hasSet && !hasUnset) return null;
  const update = {};
  if (hasSet) update.$set = set;
  if (hasUnset) update.$unset = unset;
  return update;
};

/** Applies a planned update to the loaded document in memory (same request sees it). */
const applyInMemory = (user, update) => {
  for (const [k, v] of Object.entries(update.$set ?? {})) user[k] = v;
  for (const k of Object.keys(update.$unset ?? {})) user[k] = undefined;
};

/**
 * For an authenticated request: reconcile the header with the stored zone,
 * then put the governing zone and the member's today on req and on the
 * response headers (X-User-Timezone, X-User-Today) so clients never compute
 * the day themselves. The write (only when something changes, conditional on
 * the field still holding what was read, so concurrent requests cannot fight)
 * runs in the background and never fails or delays the request.
 */
export const applyRequestTimezone = (req, res, now = new Date()) => {
  const user = req.user;
  if (!user) return null;
  try {
    const update = planTimezoneUpdate(user, timezoneFromRequest(req), now);
    if (update) {
      const guard = { _id: user._id, timezone: user.timezone ?? null };
      applyInMemory(user, update);
      User.updateOne(guard, update).catch((error) => {
        logger.warn(`Could not save the member's timezone: ${error?.message}`);
      });
    }
  } catch (error) {
    logger.warn(`Timezone header ignored: ${error?.message}`);
  }
  const timezone = userTimezoneOf(user, now);
  req.timezone = timezone;
  req.userToday = userToday(now, timezone);
  if (res?.setHeader && !res.headersSent) {
    res.setHeader('X-User-Timezone', timezone);
    res.setHeader('X-User-Today', req.userToday);
  }
  return timezone;
};

/**
 * After an OTP login (no requireAuth on that route): the same reconciliation
 * for the account just signed in, so a brand-new member gets their zone on
 * their very first request. Background, never fails the login.
 */
export const noteLoginTimezone = async (userId, req, now = new Date()) => {
  const reported = timezoneFromRequest(req);
  if (!userId || !reported) return null;
  try {
    const user = await User.findById(userId, { timezone: 1, timezoneSource: 1, timezonePending: 1 }).lean();
    if (!user) return null;
    const update = planTimezoneUpdate(user, reported, now);
    if (update) await User.updateOne({ _id: user._id, timezone: user.timezone ?? null }, update);
    return update;
  } catch (error) {
    logger.warn(`Could not save the member's timezone at login: ${error?.message}`);
    return null;
  }
};

/** The zone governing a member looked up by id (coach / admin views of a client). */
export const timezoneOfUserId = async (userId, now = new Date()) => {
  if (!userId) return DEFAULT_USER_TIMEZONE;
  const user = await User.findById(userId, { timezone: 1, timezonePending: 1 }).lean();
  return userTimezoneOf(user, now);
};

export default { TIMEZONE_HEADER, timezoneFromRequest, planTimezoneUpdate, applyRequestTimezone, noteLoginTimezone, timezoneOfUserId };
