import { businessDayOf } from './business-date.js';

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
 */
export const isEligible = (doc, state, { now, sessionId = null }) => {
  const acked = Boolean(state?.acknowledgedAt);
  const important = doc.priority !== 'normal';
  if (doc.frequency === 'everyOpen') return important ? !acked : true;
  if (important || doc.frequency === 'untilAcknowledged') return !acked;
  const seen = Boolean(state?.firstSeenAt) || (state?.impressions ?? 0) > 0;
  switch (doc.frequency) {
    case 'oncePerUser':
      return !seen && !acked;
    case 'oncePerDay':
      return (state?.lastSeenDay ?? null) !== dayIn(now, doc.timezone);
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
