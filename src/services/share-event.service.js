import { EnrolledClient } from '../models/enrolled-client.model.js';
import ShareEvent, {
  SHARE_CONTENT_TYPES,
  SHARE_OUTCOMES,
  SHARE_PLATFORMS,
} from '../models/share-event.model.js';
import User from '../models/user.model.js';
import { businessDayOf } from '../utils/business-date.js';
import { now } from '../utils/clock.js';
import { ERROR_CODES, badRequest } from '../utils/errors.js';

const fail = (message) => {
  throw badRequest(ERROR_CODES.VALIDATION_ERROR, message);
};

const oneOf = (value, list, label) => {
  if (!list.includes(value)) fail(`${label} must be one of: ${list.join(', ')}`);
  return value;
};

const text = (value, label, max) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail(`${label} must be text`);
  const t = value.trim();
  if (t.length > max) fail(`${label} must be at most ${max} characters`);
  return t || null;
};

/** POST /api/shares body. */
export const validateShareEvent = (body) => {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) fail('body must be an object');
  const outcome = oneOf(body.outcome, SHARE_OUTCOMES, 'outcome');
  return {
    contentType: oneOf(body.contentType, SHARE_CONTENT_TYPES, 'contentType'),
    contentId: text(body.contentId, 'contentId', 100),
    contentTitle: text(body.contentTitle, 'contentTitle', 120),
    platform: oneOf(body.platform, SHARE_PLATFORMS, 'platform'),
    outcome,
    // Only a completed share names where it went.
    target: outcome === 'shared' ? text(body.target, 'target', 200) : null,
  };
};

/**
 * The destination group for a native share result. Android reports
 * "package/activity", iOS an activity type (a system one, or an app's share
 * extension bundle id). Kept here, not in the app, so new apps can be grouped
 * without an app release.
 */
export const destinationOf = (target) => {
  if (!target) return 'other';
  const t = target.toLowerCase();
  if (t === 'com.apple.uikit.activity.copytopasteboard') return 'copy';
  if (t.startsWith('com.whatsapp') || t.startsWith('net.whatsapp')) return 'whatsapp';
  if (t.startsWith('com.instagram') || t.startsWith('com.burbn.instagram')) return 'instagram';
  if (t.startsWith('com.facebook')) return 'facebook';
  return 'other';
};

const isClient = async (userId) => Boolean(await EnrolledClient.exists({ userId }));

/** Records one share tap for [user]. */
export const recordShareEvent = async (user, input) => {
  await ShareEvent.create({
    userId: user._id,
    contentType: input.contentType,
    contentId: input.contentId ?? input.contentType,
    contentTitle: input.contentTitle ?? '',
    platform: input.platform,
    userType: (await isClient(user._id)) ? 'client' : 'user',
    outcome: input.outcome,
    destination: input.outcome === 'shared' ? destinationOf(input.target) : null,
    target: input.target,
    createdAt: now(),
  });
};

/**
 * GET /api/admin/share-analytics: every share event with the members and
 * content they name. The portal filters and aggregates in the browser.
 * ponytail: returns all events; fine for tens of thousands. Past that, take a
 * from/to window and aggregate here.
 */
export const shareAnalyticsDataset = async () => {
  const events = await ShareEvent.find().sort({ createdAt: 1 }).lean();
  const userIds = [...new Set(events.map((e) => String(e.userId)))];
  const [users, clients] = await Promise.all([
    User.find({ _id: { $in: userIds } }, { 'profile.name': 1, 'profile.profilePicture': 1, phone: 1, createdAt: 1 }).lean(),
    EnrolledClient.distinct('userId', { userId: { $in: userIds } }),
  ]);
  const clientSet = new Set(clients.map(String));
  const lastPlatform = new Map(events.map((e) => [String(e.userId), e.platform]));

  const contents = new Map();
  for (const e of events) {
    const id = `${e.contentType}:${e.contentId}`;
    // Feed posts have no title: the app sends the Description; events without one read "Feed Post".
    const fallback = e.contentType === 'feed' ? 'Feed Post' : '';
    contents.set(id, { id, type: e.contentType, title: e.contentTitle || contents.get(id)?.title || fallback });
  }

  return {
    updatedAt: now().toISOString(),
    /** IST business day the date filters treat as "today". */
    today: businessDayOf(now()),
    events: events.map((e) => ({
      id: String(e._id),
      at: e.createdAt.toISOString(),
      date: businessDayOf(e.createdAt),
      userId: String(e.userId),
      contentId: `${e.contentType}:${e.contentId}`,
      contentType: e.contentType,
      platform: e.platform,
      userType: e.userType,
      outcome: e.outcome,
      destination: e.destination,
    })),
    users: users.map((u) => ({
      id: String(u._id),
      name: u.profile?.name || u.phone?.normalized || 'Member',
      profilePicture: u.profile?.profilePicture ?? null,
      type: clientSet.has(String(u._id)) ? 'client' : 'user',
      platform: lastPlatform.get(String(u._id)),
      joinedAt: (u.createdAt ?? new Date(0)).toISOString(),
    })),
    contents: [...contents.values()],
  };
};
