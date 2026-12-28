import mongoose from 'mongoose';

import logger from '../config/logger.js';
import Announcement, { AnnouncementEvent, AnnouncementUserState } from '../models/announcement.model.js';
import {
  MAX_ACTIVE_ANNOUNCEMENTS,
  audienceMatches,
  compareForApp,
  dayIn,
  frequencyDayOf,
  isEligible,
  isLiveFor,
  isLocalTime,
  memberWindowBounds,
  statusOf,
  statusQuery,
} from '../utils/announcement-rules.js';
import { startOfBusinessDay } from '../utils/business-date.js';
import { now as clockNow } from '../utils/clock.js';
import { DEFAULT_USER_TIMEZONE, userToday } from '../utils/user-timezone.js';
import { ERROR_CODES, badRequest, conflict, notFound } from '../utils/errors.js';
import { assertValidImage } from '../utils/image.js';
import { pageMeta, pageParams } from '../utils/pagination.js';
import {
  ANALYTICS_MAX_DAYS,
  ANNOUNCEMENT_DEFAULTS,
  assertAnnouncement,
} from '../validators/announcement.validator.js';
import { assertTargetExists } from './banner.service.js';
import { escapeRegex } from './enrolled-client.service.js';
import { announcementImageFolder, getStorage } from './storage/index.js';

/**
 * App Announcements. The stored `state` is draft / published / paused; the
 * status the portal shows is derived from it and the UTC window at read time
 * (no background job). Members get only what the server decides is eligible.
 */

export const ANNOUNCEMENT_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
/** Clicks (and other non-impression events) are still accepted this long after the end. */
const LATE_EVENT_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const iso = (date) => (date ? new Date(date).toISOString() : null);
const idOf = (value) => (value ? String(value) : null);
const windowOut = (w) => (w ? { startDay: w.startDay, endDay: w.endDay, startTime: w.startTime, endTime: w.endTime } : null);

const announcementNotFound = () => notFound(ERROR_CODES.ANNOUNCEMENT_NOT_FOUND, 'Announcement not found');

const EDITABLE_FIELDS = Object.keys(ANNOUNCEMENT_DEFAULTS);

const actionOut = (a) => ({
  type: a.type,
  target: a.target ?? '',
  altTarget: a.altTarget ?? '',
  targetId: idOf(a.targetId),
});

export const toAdminAnnouncement = (doc, now = clockNow()) => ({
  id: String(doc._id),
  name: doc.name,
  type: doc.type,
  badgeLabel: doc.badgeLabel,
  badgeColor: doc.badgeColor,
  title: doc.title,
  message: doc.message,
  imageUrl: doc.image?.url ?? null,
  buttonLayout: doc.buttonLayout,
  primaryText: doc.primaryText,
  primaryAction: actionOut(doc.primaryAction),
  secondaryText: doc.secondaryText,
  secondaryAction: actionOut(doc.secondaryAction),
  audience: doc.audience,
  frequency: doc.frequency,
  startsAt: iso(doc.startsAt),
  endsAt: iso(doc.endsAt),
  timezone: doc.timezone,
  scheduleMode: doc.scheduleMode ?? 'absolute',
  localWindow: doc.scheduleMode === 'localTime' ? windowOut(doc.localWindow) : null,
  priority: doc.priority,
  state: doc.state,
  // For localTime this follows the worldwide envelope: "active" means the
  // window is open somewhere in the world, "expired" that it closed everywhere.
  status: statusOf(doc, now),
  revision: doc.revision,
  publishedAt: iso(doc.publishedAt),
  createdBy: idOf(doc.createdBy),
  updatedBy: idOf(doc.updatedBy),
  createdAt: iso(doc.createdAt),
  updatedAt: iso(doc.updatedAt),
  seen: doc.stats?.seen ?? 0,
  impressions: doc.stats?.impressions ?? 0,
  clicks: doc.stats?.clicks ?? 0,
});

const withStats = async (doc) => toAdminAnnouncement(doc);

// --- admin list -------------------------------------------------------------

/**
 * Announcements whose schedule, read as calendar days in their own timezone,
 * covers [day]. endsAt is exclusive, so an end at local midnight closes the
 * day before (1 ms back). Undated announcements never match.
 */
const TZ_SLACK_MS = 14 * 60 * 60 * 1000; // no timezone is further than 14 h from UTC

const scheduleCoversDay = (day) => {
  const local = (date) => ({ $dateToString: { format: '%Y-%m-%d', date, timezone: '$timezone' } });
  const dayStartUtc = Date.parse(`${day}T00:00:00.000Z`);
  return {
    // Coarse UTC bounds first (index-usable), the exact local-day test after.
    // (The envelope of a localTime announcement covers its day range plus up
    // to a day either side, so the coarse bounds hold for it too.)
    state: { $in: ['draft', 'published', 'paused'] },
    startsAt: { $ne: null, $lt: new Date(dayStartUtc + DAY_MS + TZ_SLACK_MS) },
    endsAt: { $ne: null, $gt: new Date(dayStartUtc - TZ_SLACK_MS) },
    $expr: {
      $cond: [
        { $eq: ['$scheduleMode', 'localTime'] },
        // A local-time announcement covers exactly its own day range.
        { $and: [{ $lte: ['$localWindow.startDay', day] }, { $gte: ['$localWindow.endDay', day] }] },
        {
          $and: [
            { $lte: [local('$startsAt'), day] },
            { $gte: [local({ $subtract: ['$endsAt', 1] }), day] },
          ],
        },
      ],
    },
  };
};

export const listFilter = (q, now) => {
  const and = [];
  if (q.search) {
    const rx = new RegExp(escapeRegex(q.search), 'i');
    and.push({ $or: [{ name: rx }, { title: rx }] });
  }
  if (q.type) and.push({ type: q.type });
  if (q.priority) and.push({ priority: q.priority });
  if (q.audience) and.push({ audience: q.audience });
  if (q.platform) and.push({ audience: { $in: [q.platform, 'all'] } });
  if (q.status) and.push(statusQuery(q.status, now));
  if (q.date) and.push(scheduleCoversDay(q.date));
  return and.length ? { $and: and } : {};
};

/** Global counts per derived status (filters never apply), each an index count. */
const summaryCounts = async (now) => {
  const statuses = ['draft', 'scheduled', 'active', 'paused', 'expired'];
  const [total, ...counts] = await Promise.all([
    Announcement.countDocuments({}),
    ...statuses.map((s) => Announcement.countDocuments(statusQuery(s, now))),
  ]);
  return { total, ...Object.fromEntries(statuses.map((s, i) => [s, counts[i]])) };
};

/** One page (25) for the Admin Portal: filters over every announcement first, newest edit first, _id last. */
export const listAdminAnnouncements = async (q) => {
  const { page, pageSize } = pageParams(q);
  const now = clockNow();
  const match = listFilter(q, now);
  const [rows, total, summary] = await Promise.all([
    Announcement.find(match).sort({ updatedAt: -1, _id: -1 }).skip((page - 1) * pageSize).limit(pageSize).lean(),
    Announcement.countDocuments(match),
    summaryCounts(now),
  ]);
  return {
    // Per-row stats are the record's own counters: no per-page aggregation over the events.
    announcements: rows.map((r) => toAdminAnnouncement(r, now)),
    pagination: pageMeta(page, pageSize, total),
    summary,
  };
};

const findDoc = async (id) => (mongoose.isValidObjectId(id) ? Announcement.findById(id).lean() : null);

export const getAnnouncementById = async (id) => {
  const doc = await findDoc(id);
  if (!doc) throw announcementNotFound();
  return withStats(doc);
};

// --- create / edit -----------------------------------------------------------

const actionIn = (a) => ({ type: a.type, target: a.target ?? '', altTarget: a.altTarget ?? '', targetId: idOf(a.targetId) });

/** The stored record as validator input (ObjectIds as strings). */
const editableOf = (doc) => {
  const out = {};
  for (const f of EDITABLE_FIELDS) out[f] = doc[f] ?? ANNOUNCEMENT_DEFAULTS[f];
  out.localWindow = windowOut(out.localWindow);
  out.primaryAction = actionIn(out.primaryAction);
  out.secondaryAction = actionIn(out.secondaryAction);
  return out;
};

/**
 * A button that names a coach / talk must name an active coach / published
 * talk (the banner rule) - an appScreen destination, or the "coach" offer
 * screen (checked as the coachProfile destination it opens).
 */
const assertTargets = async (a) => {
  const actions = [a.primaryAction, a.buttonLayout === 'two' ? a.secondaryAction : null];
  for (const action of actions) {
    if (action?.type === 'appScreen' && action.targetId) await assertTargetExists(action.target, action.targetId);
    if (action?.type === 'offerScreen' && action.targetId) await assertTargetExists('coachProfile', action.targetId);
  }
};

const sameAction = (x, y) => JSON.stringify(actionIn(x)) === JSON.stringify(actionIn(y));
const sameTime = (x, y) => (x ? new Date(x).getTime() : null) === (y ? new Date(y).getTime() : null);

export const createAnnouncement = async (input, adminId) => {
  const now = clockNow();
  const merged = { ...structuredClone(ANNOUNCEMENT_DEFAULTS), ...input };
  const a = assertAnnouncement(merged, { now, rejectEnded: true });
  await assertTargets(a);
  const doc = await Announcement.create({
    ...a,
    name: input.name,
    revision: 1,
    publishedAt: a.state === 'published' ? now : null,
    createdBy: adminId,
    updatedBy: adminId,
  });
  return toAdminAnnouncement(doc.toObject());
};

/**
 * PATCH: the body merged onto the stored record and judged as a whole. An
 * announcement that is (or becomes) published must be complete; an end in the
 * past is refused when it becomes published or its dates change.
 */
export const updateAnnouncement = async (id, patch, adminId) => {
  const current = await findDoc(id);
  if (!current) throw announcementNotFound();
  const now = clockNow();
  const before = editableOf(current);
  const merged = { ...before, ...patch };
  const becomesPublished = merged.state === 'published' && current.state !== 'published';
  const datesChanged =
    !sameTime(before.startsAt, merged.startsAt) ||
    !sameTime(before.endsAt, merged.endsAt) ||
    before.scheduleMode !== merged.scheduleMode ||
    JSON.stringify(windowOut(before.localWindow)) !== JSON.stringify(windowOut(merged.localWindow));
  const a = assertAnnouncement(merged, { now, rejectEnded: merged.state === 'published' && (becomesPublished || datesChanged) });
  if (becomesPublished || !sameAction(before.primaryAction, a.primaryAction) || !sameAction(before.secondaryAction, a.secondaryAction)) {
    await assertTargets(a);
  }
  const { name: _ignored, ...fields } = a;
  const set = { ...fields, name: patch.name ?? current.name, updatedBy: adminId };
  if (becomesPublished) set.publishedAt = now;
  const doc = await Announcement.findByIdAndUpdate(id, { $set: set, $inc: { revision: 1 } }, { new: true, runValidators: true }).lean();
  if (!doc) throw announcementNotFound();
  return withStats(doc);
};

const invalidState = (message) => conflict(ERROR_CODES.ANNOUNCEMENT_INVALID_STATE, message);

/**
 * Moves [current] to [state] only if nobody changed its state meanwhile;
 * otherwise returns the record as it now is.
 */
const switchState = async (current, set) => {
  const doc = await Announcement.findOneAndUpdate({ _id: current._id, state: current.state }, { $set: set }, { new: true }).lean();
  return withStats(doc ?? (await Announcement.findById(current._id).lean()));
};

/** Publish (and resume): validated as a publish; publishing a published one changes nothing. */
const goLive = async (id, adminId, { allowDraft }) => {
  const current = await findDoc(id);
  if (!current) throw announcementNotFound();
  if (current.state === 'published') return withStats(current);
  if (current.state === 'draft' && !allowDraft) throw invalidState('Only a paused announcement can be resumed');
  const now = clockNow();
  const a = assertAnnouncement({ ...editableOf(current), state: 'published' }, { now, rejectEnded: true });
  await assertTargets(a);
  return switchState(current, { state: 'published', publishedAt: current.publishedAt ?? now, updatedBy: adminId });
};

export const publishAnnouncement = (id, adminId) => goLive(id, adminId, { allowDraft: true });
export const resumeAnnouncement = (id, adminId) => goLive(id, adminId, { allowDraft: false });

export const pauseAnnouncement = async (id, adminId) => {
  const current = await findDoc(id);
  if (!current) throw announcementNotFound();
  if (current.state === 'paused') return withStats(current);
  if (current.state === 'draft') throw invalidState('Only a published announcement can be paused');
  return switchState(current, { state: 'paused', updatedBy: adminId });
};

/** A draft copy: same content and image file (shared - files are removed only when no announcement uses them). */
export const duplicateAnnouncement = async (id, adminId) => {
  const current = await findDoc(id);
  if (!current) throw announcementNotFound();
  const suffix = ' (Copy)';
  const doc = await Announcement.create({
    ...editableOf(current),
    name: `${current.name.slice(0, 80 - suffix.length)}${suffix}`,
    image: current.image ?? null,
    state: 'draft',
    revision: 1,
    publishedAt: null,
    createdBy: adminId,
    updatedBy: adminId,
  });
  return toAdminAnnouncement(doc.toObject());
};

/** Removes an image file unless another announcement (a duplicate) still shows it. */
const discardIfUnused = async (image) => {
  if (!image?.url) return;
  if (await Announcement.exists({ 'image.url': image.url })) return;
  await getStorage()
    .remove(image.url)
    .catch((error) => logger.warn(`Could not remove an announcement image: ${error.message}`));
};

/**
 * Refused (409) while scheduled or active. Removes the record, then its image
 * and member states; interaction rows stay for analytics history.
 */
export const deleteAnnouncement = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw announcementNotFound();
  const now = clockNow();
  // Atomic: never deletes one that became live between a read and the delete.
  const doc = await Announcement.findOneAndDelete({ _id: id, $nor: [{ state: 'published', endsAt: { $gt: now } }] }).lean();
  if (!doc) {
    if (await Announcement.exists({ _id: id })) {
      throw conflict(ERROR_CODES.ANNOUNCEMENT_LIVE, 'A scheduled or active announcement cannot be deleted. Pause it first.');
    }
    throw announcementNotFound();
  }
  await AnnouncementUserState.deleteMany({ announcementId: doc._id });
  await discardIfUnused(doc.image);
};

/** Validate, store, swap atomically, then drop the old file (if no copy still uses it). */
export const setAnnouncementImage = async (id, buffer, adminId) => {
  if (!mongoose.isValidObjectId(id)) throw announcementNotFound();
  const { extension } = assertValidImage(buffer, { maxBytes: ANNOUNCEMENT_IMAGE_MAX_BYTES });
  if (!(await Announcement.exists({ _id: id }))) throw announcementNotFound();
  const storage = getStorage();
  const url = await storage.save(buffer, { folder: announcementImageFolder(id), extension });
  const image = { url, storageKey: storage.keyFor(url) };
  const before = await Announcement.findByIdAndUpdate(
    id,
    { $set: { image, updatedBy: adminId }, $inc: { revision: 1 } },
    { new: false },
  ).lean();
  if (!before) {
    await discardIfUnused(image);
    throw announcementNotFound();
  }
  if (before.image?.url && before.image.url !== url) await discardIfUnused(before.image);
  return getAnnouncementById(id);
};

export const removeAnnouncementImage = async (id, adminId) => {
  if (!mongoose.isValidObjectId(id)) throw announcementNotFound();
  const before = await Announcement.findByIdAndUpdate(
    id,
    { $set: { image: null, updatedBy: adminId }, $inc: { revision: 1 } },
    { new: false },
  ).lean();
  if (!before) throw announcementNotFound();
  await discardIfUnused(before.image);
  return getAnnouncementById(id);
};

// --- analytics ------------------------------------------------------------------

const nextDay = (day) => new Date(Date.parse(`${day}T00:00:00.000Z`) + DAY_MS).toISOString().slice(0, 10);
const addDaysTo = (day, n) => new Date(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
const ratio = (a, b) => (b > 0 ? Math.round((a / b) * 10000) / 10000 : 0);

/**
 * Totals, platform split and a day-by-day series for one announcement, days
 * read in its own timezone. Default range: its whole run so far (start day to
 * the earlier of its end and today), at most 366 days.
 */
export const announcementAnalytics = async (id, { from, to }) => {
  const doc = await findDoc(id);
  if (!doc) throw announcementNotFound();
  const now = clockNow();
  const tz = doc.timezone;
  const today = dayIn(now, tz);
  const runEnd = doc.endsAt && doc.endsAt.getTime() <= now.getTime() ? dayIn(new Date(doc.endsAt.getTime() - 1), tz) : today;
  let end = to ?? runEnd;
  let start = from ?? dayIn(doc.startsAt ?? doc.createdAt, tz);
  // A run that has not started yet (or a one-sided range past the other end): one day.
  if (start > end) {
    if (from) end = start;
    else start = end;
  }
  if (daysBetween(start, end) > ANALYTICS_MAX_DAYS) {
    if (from && to) {
      throw badRequest(ERROR_CODES.VALIDATION_ERROR, `The range can be at most ${ANALYTICS_MAX_DAYS} days`);
    }
    if (from) end = addDaysTo(start, ANALYTICS_MAX_DAYS - 1);
    else start = addDaysTo(end, -(ANALYTICS_MAX_DAYS - 1));
  }

  const range = { $gte: startOfBusinessDay(start, tz), $lt: startOfBusinessDay(nextDay(end), tz) };
  const ACK = ['acknowledge', 'primaryClick', 'secondaryClick'];
  const [facets] = await AnnouncementEvent.aggregate([
    { $match: { announcementId: doc._id, createdAt: range } },
    {
      $facet: {
        byType: [{ $group: { _id: { t: '$type', p: '$platform' }, n: { $sum: 1 } } }],
        uniqueUsers: [{ $match: { type: 'impression' } }, { $group: { _id: '$userId' } }, { $count: 'n' }],
        platformUsers: [
          { $match: { type: 'impression' } },
          { $group: { _id: { u: '$userId', p: '$platform' } } },
          { $group: { _id: '$_id.p', n: { $sum: 1 } } },
        ],
        ackUsers: [{ $match: { type: { $in: ACK } } }, { $group: { _id: '$userId' } }, { $count: 'n' }],
        daily: [
          { $match: { type: { $in: ['impression', 'primaryClick', 'secondaryClick'] } } },
          {
            $group: {
              _id: { d: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: tz } }, imp: { $eq: ['$type', 'impression'] } },
              n: { $sum: 1 },
            },
          },
        ],
      },
    },
  ]);

  const count = (type, platform) =>
    facets.byType.filter((r) => r._id.t === type && (platform === undefined || r._id.p === platform)).reduce((s, r) => s + r.n, 0);
  const totals = {
    impressions: count('impression'),
    uniqueUsers: facets.uniqueUsers[0]?.n ?? 0,
    dismissals: count('dismiss'),
    acknowledgements: facets.ackUsers[0]?.n ?? 0,
    primaryClicks: count('primaryClick'),
    secondaryClicks: count('secondaryClick'),
    navigationFailures: count('navigationFailed'),
  };
  totals.ctr = ratio(totals.primaryClicks + totals.secondaryClicks, totals.impressions);
  totals.ackRate = ratio(totals.acknowledgements, totals.uniqueUsers);

  const platforms = {};
  for (const p of ['android', 'ios']) {
    platforms[p] = {
      impressions: count('impression', p),
      uniqueUsers: facets.platformUsers.find((r) => r._id === p)?.n ?? 0,
      clicks: count('primaryClick', p) + count('secondaryClick', p),
    };
  }

  const byDay = new Map();
  for (const r of facets.daily) {
    const row = byDay.get(r._id.d) ?? { impressions: 0, clicks: 0 };
    if (r._id.imp) row.impressions += r.n;
    else row.clicks += r.n;
    byDay.set(r._id.d, row);
  }
  const daily = [];
  for (let d = start; d <= end; d = nextDay(d)) daily.push({ day: d, ...(byDay.get(d) ?? { impressions: 0, clicks: 0 }) });

  return { from: start, to: end, timezone: tz, totals, platforms, daily };
};

// --- app ----------------------------------------------------------------------

/** The link for THIS member's platform only - never the other store's. */
const publicAction = (a, platform) => {
  const out = { type: a.type, target: a.target ?? '', targetId: idOf(a.targetId), url: null };
  if (a.type === 'website') out.url = a.target || null;
  if (a.type === 'storeByPlatform') {
    out.url = (platform === 'ios' ? a.target : platform === 'android' ? a.altTarget : '') || null;
    out.target = out.url ?? '';
  }
  return out;
};

/**
 * When the card stops being valid for this member: the end of the announcement
 * for absolute; for localTime the end of today's local window (the member's
 * clock), so a cached card disappears at 18:00 their time, not at the envelope.
 */
const publicEndsAt = (doc, timezone) => {
  if (!isLocalTime(doc) || !doc.localWindow) return iso(doc.endsAt);
  const today = userToday(clockNow(), timezone);
  return iso(memberWindowBounds({ ...doc.localWindow, startDay: today, endDay: today }, timezone).endsAt);
};

export const toPublicAnnouncement = (doc, platform, timezone = DEFAULT_USER_TIMEZONE) => ({
  id: String(doc._id),
  type: doc.type,
  badgeLabel: doc.badgeLabel,
  badgeColor: doc.badgeColor,
  title: doc.title,
  message: doc.message,
  imageUrl: doc.image?.url ?? null,
  buttonLayout: doc.buttonLayout,
  primaryText: doc.primaryText,
  primaryAction: publicAction(doc.primaryAction, platform),
  secondaryText: doc.buttonLayout === 'two' ? doc.secondaryText : '',
  secondaryAction:
    doc.buttonLayout === 'two' && doc.secondaryAction?.type !== 'none' ? publicAction(doc.secondaryAction, platform) : null,
  frequency: doc.frequency,
  priority: doc.priority,
  // No announcement can be closed without a button tap, whatever its priority.
  dismissible: false,
  revision: doc.revision,
  endsAt: publicEndsAt(doc, timezone),
});

/** The most live candidates the app's queue reads before choosing its 3 (approved exception: a fixed cap, not a page). */
export const MAX_ACTIVE_CANDIDATES = 100;

/** The live-window candidate query (announcement_state_window index). */
export const candidateFilter = (now, platform) => ({
  state: 'published',
  startsAt: { $lte: now },
  endsAt: { $gt: now },
  audience: { $in: platform ? ['all', platform] : ['all'] },
});

/**
 * What the app should show now: live, for this platform, and due for this
 * member by frequency and acknowledgement - at most 3, most urgent first.
 * Two queries: the candidates (UTC window / envelope), then this member's
 * states for the ones live in their own zone ([timezone], req.timezone):
 * localTime announcements are kept only inside the member's local window.
 */
export const listActiveAnnouncements = async (userId, platform, sessionId, timezone = DEFAULT_USER_TIMEZONE) => {
  const now = clockNow();
  // ponytail: candidates capped at MAX_ACTIVE_CANDIDATES, newest start first - live
  // announcements are a handful; past the cap an old one could go unseen.
  const found = await Announcement.find(candidateFilter(now, platform), { name: 0, createdBy: 0, updatedBy: 0 })
    .sort({ startsAt: -1, _id: -1 })
    .limit(MAX_ACTIVE_CANDIDATES)
    .lean();
  const candidates = found.filter((c) => isLiveFor(c, now, timezone));
  if (!candidates.length) return [];
  const states = await AnnouncementUserState.find({ userId, announcementId: { $in: candidates.map((c) => c._id) } }).lean();
  const stateOf = new Map(states.map((s) => [String(s.announcementId), s]));
  return candidates
    .filter((c) => isEligible(c, stateOf.get(String(c._id)) ?? null, { now, sessionId, timezone }))
    .sort(compareForApp)
    .slice(0, MAX_ACTIVE_ANNOUNCEMENTS)
    .map((c) => toPublicAnnouncement(c, platform, timezone));
};

/**
 * The day / session an event happened in. Any event - impression or tap -
 * uses up oncePerDay / oncePerSession for that day / session (but only an
 * impression counts as "seen" for stats and oncePerUser).
 */
const seenNowFor = (doc, sessionId, now, timezone) => ({
  lastSeenDay: { $literal: frequencyDayOf(doc, now, timezone) },
  ...(sessionId ? { lastSessionId: { $literal: sessionId } } : {}),
});

/** The member-state change an event makes (an update pipeline), or null for none. */
const stateUpdateFor = (type, doc, sessionId, now, timezone) => {
  if (type === 'impression') {
    return {
      firstSeenAt: { $ifNull: ['$firstSeenAt', now] },
      lastSeenAt: now,
      ...seenNowFor(doc, sessionId, now, timezone),
      impressions: { $add: [{ $ifNull: ['$impressions', 0] }, 1] },
    };
  }
  if (['acknowledge', 'primaryClick', 'secondaryClick'].includes(type)) {
    return { acknowledgedAt: { $ifNull: ['$acknowledgedAt', now] }, ...seenNowFor(doc, sessionId, now, timezone) };
  }
  if (type === 'dismiss') return { dismissedAt: now, ...seenNowFor(doc, sessionId, now, timezone) };
  return null;
};

/** Applies the state change inside [session]; returns the row as it was before (null when this created it). */
const applyStateUpdate = (filter, set, now, session) =>
  AnnouncementUserState.collection.findOneAndUpdate(
    filter,
    [
      {
        $set: {
          ...set,
          createdAt: { $ifNull: ['$createdAt', now] },
          updatedAt: now,
          impressions: set.impressions ?? { $ifNull: ['$impressions', 0] },
        },
      },
    ],
    { upsert: true, returnDocument: 'before', session },
  );

/** The running totals one newly recorded event adds to the announcement. */
const statsIncFor = (type, before) => {
  const inc = {};
  if (type === 'impression') {
    inc['stats.impressions'] = 1;
    if (!before?.firstSeenAt) inc['stats.seen'] = 1;
  }
  if (type === 'primaryClick' || type === 'secondaryClick') inc['stats.clicks'] = 1;
  return inc;
};

/** A duplicate key error (a repeated eventId, or two first events racing to create the state row). */
const isDuplicateKey = (error) => error?.code === 11000 || error?.errorResponse?.code === 11000;

/**
 * Records one interaction. Idempotent on (user, eventId): a repeat returns
 * { recorded: false } and changes nothing. An impression needs the
 * announcement live for this member's platform (and, for localTime, inside
 * their local window in [timezone]); other events are accepted until 24 h
 * after the end.
 *
 * The event row, the member's state and the list's running totals are written
 * in ONE transaction: a crash or error part-way leaves none of them, so the
 * totals always match the stored events, and the app's retry (same eventId)
 * records the event exactly once.
 */
export const recordAnnouncementEvent = async (userId, id, input, platform, timezone = DEFAULT_USER_TIMEZONE) => {
  const doc = await findDoc(id);
  if (!doc) throw announcementNotFound();
  const now = clockNow();
  const t = now.getTime();
  const reachable = audienceMatches(doc.audience, platform);
  // Taps run from the start to 24 h after the end - for localTime, THIS
  // member's own first opening and last closing of the window.
  const bounds = isLocalTime(doc) && doc.localWindow ? memberWindowBounds(doc.localWindow, timezone) : doc;
  const ok =
    input.type === 'impression'
      ? reachable && isLiveFor(doc, now, timezone)
      : reachable &&
        doc.state !== 'draft' &&
        bounds.startsAt &&
        bounds.endsAt &&
        bounds.startsAt.getTime() <= t &&
        t < bounds.endsAt.getTime() + LATE_EVENT_MS;
  if (!ok) throw announcementNotFound();

  const memberId = new mongoose.Types.ObjectId(String(userId));
  const row = new AnnouncementEvent({
    announcementId: doc._id,
    userId,
    type: input.type,
    platform: platform ?? null,
    sessionId: input.sessionId,
    eventId: input.eventId,
    createdAt: now,
  });
  const invalid = row.validateSync();
  if (invalid) throw invalid;
  const set = stateUpdateFor(input.type, doc, input.sessionId, now, timezone);

  const write = async () => {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        // Native insert: a repeated eventId is an expected outcome here, not a DB_ERROR for the logs.
        await AnnouncementEvent.collection.insertOne(row.toObject(), { session });
        const before = set
          ? await applyStateUpdate({ announcementId: doc._id, userId: memberId }, set, now, session)
          : null;
        const inc = statsIncFor(input.type, before);
        if (Object.keys(inc).length) {
          await Announcement.collection.updateOne({ _id: doc._id }, { $inc: inc }, { session });
        }
      });
    } finally {
      await session.endSession();
    }
  };

  // Nothing is written by a failed attempt. A duplicate key means either this
  // eventId is already recorded (a retry), or a concurrent first event created
  // the state row: then try again.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await write();
      break;
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      if (await AnnouncementEvent.exists({ userId: memberId, eventId: input.eventId })) return { recorded: false };
      if (attempt >= 3) throw error;
    }
  }
  return { recorded: true };
};

/**
 * Recomputes one announcement's running totals from what is stored - the
 * events and the members' state rows - the source of truth the analytics
 * already read. Returns { before, after, changed }; writes only with apply,
 * and only the three stats fields. Repairs totals that drifted before event
 * writes became transactional.
 */
export const recountAnnouncementStats = async (id, { apply = false } = {}) => {
  const doc = await findDoc(id);
  if (!doc) throw announcementNotFound();
  const [counts] = await AnnouncementEvent.aggregate([
    { $match: { announcementId: doc._id } },
    {
      $group: {
        _id: null,
        impressions: { $sum: { $cond: [{ $eq: ['$type', 'impression'] }, 1, 0] } },
        clicks: { $sum: { $cond: [{ $in: ['$type', ['primaryClick', 'secondaryClick']] }, 1, 0] } },
      },
    },
  ]);
  const seen = await AnnouncementUserState.countDocuments({ announcementId: doc._id, firstSeenAt: { $ne: null } });
  const after = { seen, impressions: counts?.impressions ?? 0, clicks: counts?.clicks ?? 0 };
  const before = { seen: doc.stats?.seen ?? 0, impressions: doc.stats?.impressions ?? 0, clicks: doc.stats?.clicks ?? 0 };
  const changed = before.seen !== after.seen || before.impressions !== after.impressions || before.clicks !== after.clicks;
  if (apply && changed) {
    await Announcement.collection.updateOne(
      { _id: doc._id },
      { $set: { 'stats.seen': after.seen, 'stats.impressions': after.impressions, 'stats.clicks': after.clicks } },
    );
  }
  return { id: String(doc._id), before, after, changed };
};
