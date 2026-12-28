import { businessDayOf } from './business-date.js';
import { DEFAULT_USER_TIMEZONE, userLocalDateTime } from './user-timezone.js';

/**
 * Pure announcement rules - status, the status filter, who is eligible, app
 * order - kept free of the database so they are unit-tested on their own.
 */

const time = (d) => (d ? new Date(d).getTime() : null);

/**
 * The derived status (never stored). draft -> draft; paused -> paused unless it
 * has ended (expired); published -> scheduled / active / expired by its window.
 */
export const statusOf = (doc, now) => {
  const t = now.getTime();
  const ends = time(doc.endsAt);
  if (doc.state === 'draft') return 'draft';
  if (doc.state === 'paused') return ends !== null && t >= ends ? 'expired' : 'paused';
  if (ends !== null && t >= ends) return 'expired';
  const starts = time(doc.startsAt);
  if (starts !== null && t < starts) return 'scheduled';
  return 'active';
};

/** A derived status as a query on the stored fields (uses the state/startsAt/endsAt index). */
export const statusQuery = (status, now) => {
  switch (status) {
    case 'draft':
      return { state: 'draft' };
    case 'paused':
      return { state: 'paused', $or: [{ endsAt: null }, { endsAt: { $gt: now } }] };
    case 'expired':
      return { state: { $in: ['published', 'paused'] }, endsAt: { $lte: now } };
    case 'scheduled':
      return { state: 'published', startsAt: { $gt: now }, endsAt: { $gt: now } };
    case 'active':
      return { state: 'published', startsAt: { $lte: now }, endsAt: { $gt: now } };
    default:
      throw new Error(`Unknown status ${status}`);
  }
};

/** The calendar day [instant] falls on in [timeZone]. */
export const dayIn = (instant, timeZone) => businessDayOf(instant, timeZone);

/** Live for the app: published and now inside [startsAt, endsAt). */
export const isLiveAt = (doc, now) =>
  doc.state === 'published' && doc.startsAt && doc.endsAt && time(doc.startsAt) <= now.getTime() && now.getTime() < time(doc.endsAt);

// --- local-time schedule ---------------------------------------------------------

/**
 * scheduleMode 'localTime': the admin sets a wall-clock window (startTime to
 * endTime, same day) shown on every day from startDay to endDay inclusive,
 * read in EACH MEMBER's own zone - 17:00-18:00 is 5-6 PM in Kolkata for an
 * India member and 5-6 PM in New York for a New York member.
 *
 * startsAt / endsAt are still stored, as the outer UTC envelope: the instant
 * the window first opens anywhere on Earth (UTC+14) and the instant it last
 * closes anywhere (UTC-12). So the announcement_state_window candidate query,
 * the derived portal status ("active" = active somewhere in the world) and
 * the delete guard keep working unchanged; the exact per-member test
 * (isInLocalWindow) then runs on the candidates.
 */
export const SCHEDULE_MODES = ['absolute', 'localTime'];

/** No inhabited zone is ahead of UTC+14 or behind UTC-12. */
const MAX_AHEAD_MS = 14 * 60 * 60 * 1000;
const MAX_BEHIND_MS = 12 * 60 * 60 * 1000;

/** 'HH:mm' (00:00-23:59) to minutes since midnight. */
export const minutesOf = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
};

const wallClockUtc = (day, hhmm) => Date.parse(`${day}T${hhmm}:00.000Z`);

/** The outer UTC envelope of a local window: { startsAt, endsAt } (Dates). */
export const localWindowEnvelope = (w) => ({
  startsAt: new Date(wallClockUtc(w.startDay, w.startTime) - MAX_AHEAD_MS),
  endsAt: new Date(wallClockUtc(w.endDay, w.endTime) + MAX_BEHIND_MS),
});

/**
 * Is it inside [w] for a member in [timeZone] at [now]? Local day within
 * [startDay, endDay] and local minutes within [startTime, endTime). DST-safe:
 * reads the member's actual wall clock (Intl), never a fixed offset.
 */
export const isInLocalWindow = (w, now, timeZone) => {
  if (!w) return false;
  const local = userLocalDateTime(now, timeZone);
  if (local.day < w.startDay || local.day > w.endDay) return false;
  return local.minutes >= minutesOf(w.startTime) && local.minutes < minutesOf(w.endTime);
};

/**
 * The instant a wall-clock [day] [hhmm] happens in [timeZone] (DST-correct:
 * the offset is read at the candidate instant, not assumed). A time that
 * happens twice (fall back) resolves to the candidate that reads back as
 * [hhmm]; a time the clock skips (spring forward) to just after the jump.
 */
export const zonedInstant = (day, hhmm, timeZone) => {
  const wall = wallClockUtc(day, hhmm);
  const offsetAt = (instant) => {
    const l = userLocalDateTime(new Date(instant), timeZone);
    return wallClockUtc(l.day, l.time) - Math.floor(instant / 60000) * 60000;
  };
  const first = wall - offsetAt(wall);
  const second = wall - offsetAt(first);
  const readsBack = (instant) => {
    const l = userLocalDateTime(new Date(instant), timeZone);
    return l.day === day && l.time === hhmm;
  };
  if (readsBack(first)) return new Date(first);
  if (readsBack(second)) return new Date(second);
  return new Date(Math.max(first, second));
};

/** This member's own first opening and last closing of [w] (UTC instants). */
export const memberWindowBounds = (w, timeZone) => ({
  startsAt: zonedInstant(w.startDay, w.startTime, timeZone),
  endsAt: zonedInstant(w.endDay, w.endTime, timeZone),
});

export const isLocalTime = (doc) => doc?.scheduleMode === 'localTime';

/**
 * Live for THIS member now: published and in the UTC window, and for a
 * localTime announcement also inside the member's own local window.
 */
export const isLiveFor = (doc, now, timeZone = DEFAULT_USER_TIMEZONE) =>
  isLiveAt(doc, now) && (!isLocalTime(doc) || isInLocalWindow(doc.localWindow, now, timeZone));

/**
 * The day oncePerDay counts in: the member's own day for a localTime
 * announcement (it follows their clock), else the announcement's timezone.
 */
export const frequencyDayOf = (doc, now, memberTimezone = DEFAULT_USER_TIMEZONE) =>
  dayIn(now, isLocalTime(doc) ? memberTimezone : doc.timezone);

/** Unknown platform sees only audience 'all'. */
export const audienceMatches = (audience, platform) => audience === 'all' || (platform != null && audience === platform);

/**
 * Should [doc] show to a member whose history with it is [state] (null = never
 * seen), now, in app session [sessionId]?
 *
 * - Important / critical, and untilAcknowledged: keep showing until
 *   acknowledged (a button tap); a close (X) is not an acknowledgement.
 * - Normal everyOpen: always, acknowledged or not.
 * - Normal oncePerUser: once - gone after the first impression or tap.
 * - Normal oncePerDay / oncePerSession: a tap or a close ends it for the
 *   current day / session only (lastSeenDay / lastSessionId, stamped by an
 *   impression or any interaction); acknowledgement does not end it for good.
 *   Without a sessionId, oncePerSession behaves like oncePerUser.
 *   The day is the member's own ([timezone]) for a localTime announcement,
 *   the announcement's timezone otherwise (frequencyDayOf).
 */
export const isEligible = (doc, state, { now, sessionId = null, timezone = DEFAULT_USER_TIMEZONE }) => {
  const acked = Boolean(state?.acknowledgedAt);
  const important = doc.priority !== 'normal';
  if (doc.frequency === 'everyOpen') return important ? !acked : true;
  if (important || doc.frequency === 'untilAcknowledged') return !acked;
  const seen = Boolean(state?.firstSeenAt) || (state?.impressions ?? 0) > 0;
  switch (doc.frequency) {
    case 'oncePerUser':
      return !seen && !acked;
    case 'oncePerDay':
      return (state?.lastSeenDay ?? null) !== frequencyDayOf(doc, now, timezone);
    case 'oncePerSession':
      if (!sessionId) return !seen && !acked;
      return (state?.lastSessionId ?? null) !== sessionId;
    default:
      return false;
  }
};

const PRIORITY_RANK = { critical: 0, important: 1, normal: 2 };

/** App order: critical > important > normal, then the latest start first. */
export const compareForApp = (a, b) =>
  PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
  time(b.startsAt) - time(a.startsAt) ||
  String(b._id).localeCompare(String(a._id));

export const MAX_ACTIVE_ANNOUNCEMENTS = 3;
