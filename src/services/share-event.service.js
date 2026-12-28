import mongoose from 'mongoose';

import { EnrolledClient } from '../models/enrolled-client.model.js';
import ShareEvent, {
  SHARE_CONTENT_TYPES,
  SHARE_OUTCOMES,
  SHARE_PLATFORMS,
} from '../models/share-event.model.js';
import User from '../models/user.model.js';
import env from '../config/env.js';
import { addCalendarDays, businessDayOf, isCalendarDay, startOfBusinessDay } from '../utils/business-date.js';
import { now } from '../utils/clock.js';
import { ERROR_CODES, badRequest } from '../utils/errors.js';
import { PAGE_SIZE, pageMeta, pageParams } from '../utils/pagination.js';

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


/*
 * Share Analytics (admin, read-only). Everything is aggregated here, never in
 * the browser: the portal gets per-day counts (the "cube"), distinct-member
 * figures and 25-row ranking pages, so a response grows with the period's
 * length, not with how many taps were recorded.
 *
 * Every figure takes the same filters: the period (inclusive yyyy-mm-dd
 * business days), contentType and platform.
 */

/** Longest period one request may cover (about three years). */
export const SHARE_MAX_RANGE_DAYS = 1100;

const APP_SELECTED = { outcome: 'shared', destination: { $ne: 'copy' } };
const IS_APP_SELECTED = { $and: [{ $eq: ['$outcome', 'shared'] }, { $ne: ['$destination', 'copy'] }] };
const tally = (cond) => ({ $sum: { $cond: [cond, 1, 0] } });
/** clicks = every tap; opened = cancelled + app selected + copied; Copy is never an app selection. */
const FUNNEL = {
  clicks: { $sum: 1 },
  opened: tally({ $ne: ['$outcome', 'notOpened'] }),
  cancelled: tally({ $eq: ['$outcome', 'cancelled'] }),
  shared: tally(IS_APP_SELECTED),
  copied: tally({ $and: [{ $eq: ['$outcome', 'shared'] }, { $eq: ['$destination', 'copy'] }] }),
};
const sumOf = (fields) => Object.fromEntries(fields.map((f) => [f, { $sum: `$${f}` }]));
const FUNNEL_SUM = sumOf(Object.keys(FUNNEL));
const percentOf = (part) => ({ $cond: [{ $gt: ['$opened', 0] }, { $multiply: [{ $divide: [part, '$opened'] }, 100] }, 0] });
const RATES = { completionRate: percentOf('$shared'), cancellationRate: percentOf('$cancelled') };

/** The portal's content type labels: the Type column searches and sorts by them. */
export const SHARE_CONTENT_TYPE_LABELS = {
  feed: 'GOGETFEED Posts',
  talks: 'Talks Videos',
  bodyReport: 'Body Reports',
  visualStats: 'Visual Stats / Transformations',
  ambassador: 'Brand Ambassador Invites',
  coachCard: 'Coach Promo Cards',
  calculator: 'Calculators',
};
const TYPE_LABEL = { $switch: { branches: Object.entries(SHARE_CONTENT_TYPE_LABELS).map(([k, v]) => ({ case: { $eq: ['$type', k] }, then: v })), default: '$type' } };

/** Members by app selections in the period: "User Activity" on the portal. */
export const SHARE_ACTIVITY = { high: { $gte: 10 }, moderate: { $gte: 3, $lte: 9 }, low: { $gte: 1, $lte: 2 } };
const inActivity = (key) => {
  const r = SHARE_ACTIVITY[key];
  return { $and: [{ $gte: ['$shared', r.$gte] }, ...(r.$lte ? [{ $lte: ['$shared', r.$lte] }] : [])] };
};

const USER_SORTS = { name: 'nameKey', typeLabel: 'typeLabel', shared: 'shared', clicks: 'clicks', opened: 'opened', cancelled: 'cancelled', completionRate: 'completionRate' };
const CONTENT_SORTS = { title: 'titleKey', typeLabel: 'typeLabel', shared: 'shared', clicks: 'clicks', opened: 'opened', cancelled: 'cancelled', completionRate: 'completionRate' };

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const memberName = (u) => u?.profile?.name || u?.phone?.normalized || 'Member';

const optionalOneOf = (value, list, label) => (value === undefined || value === '' || value === 'all' ? null : oneOf(value, list, label));

/** ?from&to&contentType&platform -> the period and filters (default: the 30 days ending today). */
export const validateShareQuery = (query = {}, at = now()) => {
  for (const key of ['from', 'to']) {
    if (query[key] !== undefined && query[key] !== '' && !isCalendarDay(query[key])) fail(`${key} must be a date written yyyy-mm-dd`);
  }
  const to = query.to || businessDayOf(at);
  const from = query.from || addCalendarDays(to, -29);
  if (from > to) fail('from must not be after to');
  if (addCalendarDays(from, SHARE_MAX_RANGE_DAYS - 1) < to) fail(`The period must be at most ${SHARE_MAX_RANGE_DAYS} days`);
  return {
    from,
    to,
    contentType: optionalOneOf(query.contentType, SHARE_CONTENT_TYPES, 'contentType'),
    platform: optionalOneOf(query.platform, SHARE_PLATFORMS, 'platform'),
  };
};

/** A ranking page: the period and filters plus search, sort, dir, activity and page (25 per page). */
const validateRankingQuery = (query, sorts) => ({
  ...validateShareQuery(query),
  search: text(query.search, 'search', 100),
  sort: optionalOneOf(query.sort, Object.keys(sorts), 'sort') ?? 'shared',
  dir: optionalOneOf(query.dir, ['asc', 'desc'], 'dir') ?? 'desc',
  activity: optionalOneOf(query.activity, Object.keys(SHARE_ACTIVITY), 'activity'),
  ...pageParams(query),
});
export const validateShareUsersQuery = (query = {}) => validateRankingQuery(query, USER_SORTS);
export const validateShareContentsQuery = (query = {}) => validateRankingQuery(query, CONTENT_SORTS);

/** "type:id" as the portal names a content item. */
export const parseShareContentKey = (key) => {
  const i = typeof key === 'string' ? key.indexOf(':') : -1;
  const type = i > 0 ? key.slice(0, i) : null;
  const id = i > 0 ? key.slice(i + 1) : '';
  if (!SHARE_CONTENT_TYPES.includes(type) || !id || id.length > 100) fail('content must be written type:id');
  return { type, id };
};

const daysIn = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
const dayRange = (from, to) => ({ $gte: startOfBusinessDay(from), $lt: startOfBusinessDay(addCalendarDays(to, 1)) });
const periodMatch = ({ from, to, contentType, platform }) => ({
  createdAt: dayRange(from, to),
  ...(contentType && { contentType }),
  ...(platform && { platform }),
});
const formatted = (format) => ({ $dateToString: { date: '$createdAt', format, timezone: env.businessTimezone } });

/** Chart bucket size for a period; the portal's autoGranularity uses the same rule. */
export const granularityOf = (from, to) => {
  const n = daysIn(from, to);
  return n <= 45 ? 'day' : n <= 200 ? 'week' : 'month';
};
/** The bucket a tap falls in: its day, its 7-day block counted from [from], or its month. */
const bucketOf = (from, granularity) => {
  if (granularity === 'day') return formatted('%Y-%m-%d');
  if (granularity === 'month') return formatted('%Y-%m');
  return { $floor: { $divide: [{ $dateDiff: { startDate: startOfBusinessDay(from), endDate: '$createdAt', unit: 'day', timezone: env.businessTimezone } }, 7] } };
};
const bucketKey = (from, granularity, b) => (granularity === 'week' ? addCalendarDays(from, b * 7) : b);

/** The first day of the month [n] months before [day]'s month. */
const monthsBack = (day, n) => {
  const [y, m] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 - n, 1)).toISOString().slice(0, 10);
};

/**
 * Tap counts per day and attribute combination. ponytail: rows are bounded by
 * days x 196 attribute combinations (7 types x 2 platforms x 2 member types x 7
 * outcomes), whatever the tap volume; a daily rollup collection is the upgrade
 * if long periods get slow.
 */
const cubeOf = async (match) =>
  (
    await ShareEvent.aggregate([
      { $match: match },
      { $group: { _id: { d: formatted('%Y-%m-%d'), t: '$contentType', p: '$platform', u: '$userType', o: '$outcome', x: '$destination' }, n: { $sum: 1 } } },
      { $sort: { '_id.d': 1, '_id.t': 1, '_id.p': 1, '_id.u': 1, '_id.o': 1, '_id.x': 1 } },
    ])
  ).map(({ _id, n }) => ({ date: _id.d, contentType: _id.t, platform: _id.p, userType: _id.u, outcome: _id.o, destination: _id.x ?? null, n }));

const countDistinctUsers = async (match) => (await ShareEvent.aggregate([{ $match: match }, { $group: { _id: '$userId' } }, { $count: 'n' }]))[0]?.n ?? 0;

const nonEmpty = (path) => ({ $gt: [{ $strLenCP: { $ifNull: [path, ''] } }, 0] });
/** Name, avatar and member type (client = has an enrollment) for rows keyed by userId. */
const MEMBER_JOIN = [
  { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user', pipeline: [{ $project: { 'profile.name': 1, 'profile.profilePicture': 1, 'phone.normalized': 1 } }] } },
  { $lookup: { from: 'enrolledclients', localField: '_id', foreignField: 'userId', as: 'enrolled', pipeline: [{ $limit: 1 }, { $project: { _id: 1 } }] } },
  { $set: { user: { $first: '$user' }, type: { $cond: [{ $gt: [{ $size: '$enrolled' }, 0] }, 'client', 'user'] } } },
  {
    $set: {
      name: { $switch: { branches: [{ case: nonEmpty('$user.profile.name'), then: '$user.profile.name' }, { case: nonEmpty('$user.phone.normalized'), then: '$user.phone.normalized' }], default: 'Member' } },
      typeLabel: { $cond: [{ $eq: ['$type', 'client'] }, 'Client', 'User'] },
    },
  },
  { $set: { nameKey: { $toLower: '$name' } } },
];

/**
 * Rank by app selections, then clicks, then id: $documentNumber takes one
 * sort field, so the three are folded into one string that sorts the same way.
 */
const padded = (n) => ({ $substrCP: [{ $concat: ['000000000000', { $toString: { $subtract: [999_999_999_999, n] } }] }, { $subtract: [{ $strLenCP: { $concat: ['000000000000', { $toString: { $subtract: [999_999_999_999, n] } }] } }, 12] }, 12] });
const rankBy = (id) => [
  { $set: { rankKey: { $concat: [padded('$shared'), padded('$clicks'), id] } } },
  { $setWindowFields: { sortBy: { rankKey: 1 }, output: { rank: { $documentNumber: {} } } } },
  { $unset: 'rankKey' },
];

const searchStage = (search, fields) => {
  if (!search) return [];
  const rx = { $regex: escapeRegex(search), $options: 'i' };
  return [{ $match: { $or: fields.map((f) => ({ [f]: rx })) } }];
};

const topTypeOf = (types) => {
  const best = [...types].filter((t) => t.s > 0).sort((a, b) => b.s - a.s || SHARE_CONTENT_TYPES.indexOf(a.t) - SHARE_CONTENT_TYPES.indexOf(b.t))[0];
  return best ? best.t : null;
};

const toUserRow = (r) => ({
  id: String(r._id),
  name: r.name,
  profilePicture: r.user?.profile?.profilePicture ?? null,
  type: r.type,
  typeLabel: r.typeLabel,
  clicks: r.clicks,
  opened: r.opened,
  cancelled: r.cancelled,
  shared: r.shared,
  copied: r.copied,
  completionRate: r.completionRate,
  cancellationRate: r.cancellationRate,
  topContentType: topTypeOf(r.types),
  lastSharedAt: r.lastSharedAt ? r.lastSharedAt.toISOString() : null,
  rank: r.rank,
});

/**
 * Members ranked by app selections (ties: clicks, then id). [rank] is that
 * ranking, whatever the page is sorted by; search and sort come after it, the
 * same as the portal table always did. The name join runs before paging only
 * when search or a name/type sort needs it.
 */
const rankUsers = async (match, { activity = null, onlyShared = false, search = null, sort = 'shared', dir = 'desc', skip = 0, limit = PAGE_SIZE } = {}) => {
  const needsJoin = Boolean(search) || sort === 'name' || sort === 'typeLabel';
  const [res] = await ShareEvent.aggregate([
    { $match: match },
    { $group: { _id: { u: '$userId', t: '$contentType' }, ...FUNNEL, lastSharedAt: { $max: { $cond: [IS_APP_SELECTED, '$createdAt', null] } } } },
    { $group: { _id: '$_id.u', ...FUNNEL_SUM, lastSharedAt: { $max: '$lastSharedAt' }, types: { $push: { t: '$_id.t', s: '$shared' } } } },
    ...(activity ? [{ $match: { $expr: inActivity(activity) } }] : onlyShared ? [{ $match: { shared: { $gt: 0 } } }] : []),
    { $set: RATES },
    ...rankBy({ $toString: '$_id' }),
    ...(needsJoin ? MEMBER_JOIN : []),
    ...(search ? [{ $set: { idText: { $toString: '$_id' } } }] : []),
    ...searchStage(search, ['name', 'typeLabel', 'idText']),
    {
      $facet: {
        rows: [{ $sort: { [USER_SORTS[sort]]: dir === 'asc' ? 1 : -1, rank: 1 } }, { $skip: skip }, { $limit: limit }, ...(needsJoin ? [] : MEMBER_JOIN)],
        total: [{ $count: 'n' }],
      },
    },
  ]);
  return { rows: res.rows.map(toUserRow), total: res.total[0]?.n ?? 0 };
};

/** Content ranked the same way; [uniqueSharers] is counted for the page's rows only. */
const rankContents = async (match, { onlyShared = false, search = null, sort = 'shared', dir = 'desc', skip = 0, limit = PAGE_SIZE } = {}) => {
  const [res] = await ShareEvent.aggregate([
    { $match: match },
    {
      $group: {
        _id: { t: '$contentType', c: '$contentId' },
        ...FUNNEL,
        // The latest non-empty title (an edited post shows its current Description).
        titled: { $max: { $cond: [nonEmpty('$contentTitle'), { at: '$createdAt', title: '$contentTitle' }, null] } },
      },
    },
    ...(onlyShared ? [{ $match: { shared: { $gt: 0 } } }] : []),
    { $set: { id: { $concat: ['$_id.t', ':', '$_id.c'] }, type: '$_id.t', ...RATES } },
    // Feed posts have no title: the app sends the Description; one without reads "Feed Post".
    { $set: { title: { $ifNull: ['$titled.title', { $cond: [{ $eq: ['$type', 'feed'] }, 'Feed Post', '$id'] }] }, typeLabel: TYPE_LABEL } },
    { $set: { titleKey: { $toLower: '$title' } } },
    ...rankBy('$id'),
    ...searchStage(search, ['title', 'typeLabel', 'id']),
    {
      $facet: {
        rows: [{ $sort: { [CONTENT_SORTS[sort]]: dir === 'asc' ? 1 : -1, rank: 1 } }, { $skip: skip }, { $limit: limit }],
        total: [{ $count: 'n' }],
      },
    },
  ]);
  const sharers = res.rows.length
    ? await ShareEvent.aggregate([
        { $match: { ...match, ...APP_SELECTED, $or: res.rows.map((r) => ({ contentType: r._id.t, contentId: r._id.c })) } },
        { $group: { _id: { t: '$contentType', c: '$contentId', u: '$userId' } } },
        { $group: { _id: { $concat: ['$_id.t', ':', '$_id.c'] }, n: { $sum: 1 } } },
      ])
    : [];
  const sharersOf = new Map(sharers.map((s) => [s._id, s.n]));
  return {
    rows: res.rows.map((r) => ({
      id: r.id,
      title: r.title,
      type: r.type,
      typeLabel: r.typeLabel,
      clicks: r.clicks,
      opened: r.opened,
      cancelled: r.cancelled,
      shared: r.shared,
      copied: r.copied,
      completionRate: r.completionRate,
      cancellationRate: r.cancellationRate,
      uniqueSharers: sharersOf.get(r.id) ?? 0,
      rank: r.rank,
    })),
    total: res.total[0]?.n ?? 0,
  };
};

const ACTIVITY_SUMS = Object.fromEntries(
  Object.keys(SHARE_ACTIVITY).flatMap((k) => [
    [`${k}Users`, tally(inActivity(k))],
    [`${k}Shared`, { $sum: { $cond: [inActivity(k), '$shared', 0] } }],
  ]),
);
const toCounts = (rows) => Object.fromEntries(rows.map((r) => [r._id, r.n]));

/** Distinct-member figures over the period's app selections. */
const sharerFigures = async (period, granularity) => {
  const [f] = await ShareEvent.aggregate([
    { $match: { ...periodMatch(period), ...APP_SELECTED } },
    {
      $facet: {
        users: [{ $group: { _id: '$userId', shared: { $sum: 1 } } }, { $group: { _id: null, sharers: { $sum: 1 }, ...ACTIVITY_SUMS } }],
        content: [{ $group: { _id: { t: '$contentType', c: '$contentId' } } }, { $group: { _id: '$_id.t', n: { $sum: 1 } } }],
        ...(granularity && {
          userTypes: [{ $group: { _id: { u: '$userId', ut: '$userType' } } }, { $group: { _id: '$_id.ut', n: { $sum: 1 } } }],
          types: [
            { $group: { _id: { t: '$contentType', u: '$userId' }, n: { $sum: 1 } } },
            { $sort: { n: -1, '_id.u': 1 } },
            { $group: { _id: '$_id.t', sharers: { $sum: 1 }, shares: { $sum: '$n' }, top: { $first: '$_id.u' }, topShares: { $first: '$n' } } },
          ],
          buckets: [{ $group: { _id: { b: bucketOf(period.from, granularity), u: '$userId' } } }, { $group: { _id: '$_id.b', n: { $sum: 1 } } }, { $sort: { _id: 1 } }],
        }),
      },
    },
  ]);
  const u = f.users[0] ?? {};
  const contentByType = toCounts(f.content);
  const figures = { sharers: u.sharers ?? 0, uniqueContent: Object.values(contentByType).reduce((s, n) => s + n, 0) };
  if (!granularity) return figures;
  return {
    ...figures,
    contentByType,
    sharersByUserType: toCounts(f.userTypes),
    sharersByBucket: f.buckets.map((b) => ({ key: bucketKey(period.from, granularity, b._id), n: b.n })),
    activity: Object.fromEntries(Object.keys(SHARE_ACTIVITY).map((k) => [k, { users: u[`${k}Users`] ?? 0, shared: u[`${k}Shared`] ?? 0 }])),
    types: f.types,
  };
};

/**
 * Sharers in the period who had an app selection before it (any content, any
 * platform). ponytail: $in over the period's sharers (16 MB distinct ceiling,
 * about 400k members) and, until the proposed {userId, outcome, createdAt}
 * index exists, one pass over the older taps.
 */
const repeatSharers = async (period) => {
  const ids = await ShareEvent.distinct('userId', { ...periodMatch(period), ...APP_SELECTED });
  if (!ids.length) return 0;
  return countDistinctUsers({ userId: { $in: ids }, ...APP_SELECTED, createdAt: { $lt: startOfBusinessDay(period.from) } });
};

/**
 * GET /api/admin/share-analytics?from&to&contentType&platform: the headline
 * figures. [cube] spans the period, the one before it and the Trends months;
 * the rankings themselves are the paged /users and /contents lists.
 */
export const shareAnalyticsSummary = async (q = validateShareQuery()) => {
  const n = daysIn(q.from, q.to);
  const prev = { ...q, from: addCalendarDays(q.from, -n), to: addCalendarDays(q.from, -1) };
  const granularity = granularityOf(q.from, q.to);
  const cubeFrom = [prev.from, monthsBack(q.to, 6)].sort()[0];
  const [cube, oldest, current, previous, repeat, topUsers, topContent] = await Promise.all([
    cubeOf(periodMatch({ ...q, from: cubeFrom })),
    ShareEvent.findOne({}, { createdAt: 1 }).sort({ createdAt: 1 }).lean(),
    sharerFigures(q, granularity),
    sharerFigures(prev, null),
    repeatSharers(q),
    rankUsers(periodMatch(q), { onlyShared: true, limit: 10 }),
    rankContents(periodMatch(q), { onlyShared: true, limit: 10 }),
  ]);
  const tops = await User.find({ _id: { $in: current.types.map((t) => t.top) } }, { 'profile.name': 1, 'profile.profilePicture': 1, 'phone.normalized': 1 }).lean();
  const names = new Map(tops.map((u) => [String(u._id), { id: String(u._id), name: memberName(u), profilePicture: u.profile?.profilePicture ?? null }]));
  const { types, ...figures } = current;
  return {
    updatedAt: now().toISOString(),
    /** IST business day the date filters treat as "today". */
    today: businessDayOf(now()),
    /** The oldest tap ever recorded, or null. */
    firstDay: oldest ? businessDayOf(oldest.createdAt) : null,
    from: q.from,
    to: q.to,
    prevFrom: prev.from,
    prevTo: prev.to,
    cubeFrom,
    granularity,
    cube,
    current: {
      ...figures,
      segments: { repeat, firstTime: figures.sharers - repeat },
      typeStats: SHARE_CONTENT_TYPES.flatMap((t) => {
        const s = types.find((x) => x._id === t);
        if (!s) return [];
        const top = names.get(String(s.top));
        return [{ type: t, sharers: s.sharers, shares: s.shares, top: top ? { id: top.id, name: top.name, profilePicture: top.profilePicture, shares: s.topShares } : null }];
      }),
      topUsers: topUsers.rows,
      topContent: topContent.rows,
    },
    previous,
  };
};

/** GET /api/admin/share-analytics/users: one page (25) of members ranked by app selections. */
export const listShareUsers = async (q) => {
  const result = await rankUsers(periodMatch(q), { activity: q.activity, onlyShared: Boolean(q.activity), search: q.search, sort: q.sort, dir: q.dir, skip: q.skip });
  return { users: result.rows, pagination: pageMeta(q.page, q.pageSize, result.total) };
};

/** GET /api/admin/share-analytics/contents: one page (25) of content ranked by app selections. */
export const listShareContents = async (q) => {
  const result = await rankContents(periodMatch(q), { search: q.search, sort: q.sort, dir: q.dir, skip: q.skip });
  return { contents: result.rows, pagination: pageMeta(q.page, q.pageSize, result.total) };
};

/** GET /api/admin/share-analytics/contents/:key: one content item over the period. */
export const shareContentDetail = async (q, key) => {
  // A content type filter for another type leaves nothing to show.
  const match = q.contentType && q.contentType !== key.type ? null : { ...periodMatch(q), contentType: key.type, contentId: key.id };
  const [row, cube, uniqueSharers, topSharers] = match
    ? await Promise.all([
        rankContents(match, { limit: 1 }),
        cubeOf(match),
        countDistinctUsers({ ...match, ...APP_SELECTED }),
        rankUsers(match, { onlyShared: true, limit: 5 }),
      ])
    : [{ rows: [] }, [], 0, { rows: [] }];
  return {
    content: { id: `${key.type}:${key.id}`, type: key.type, title: row.rows[0]?.title ?? null },
    uniqueSharers,
    cube,
    topSharers: topSharers.rows,
  };
};

/** GET /api/admin/share-analytics/users/:id?page: one member over the period, history 25 per page (newest first). */
export const shareUserDetail = async (q, userId) => {
  if (!mongoose.isValidObjectId(userId)) fail('user id is not valid');
  const user = await User.findById(userId, { 'profile.name': 1, 'profile.profilePicture': 1, phone: 1, createdAt: 1 }).lean();
  if (!user) return null;
  const match = { ...periodMatch(q), userId: user._id };
  const { page, pageSize, skip } = pageParams(q);
  const [cube, client, history, latest] = await Promise.all([
    cubeOf(match),
    isClient(user._id),
    ShareEvent.find(match, { contentType: 1, contentId: 1, contentTitle: 1, platform: 1, outcome: 1, destination: 1, createdAt: 1 })
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(pageSize)
      .lean(),
    ShareEvent.findOne(match, { platform: 1 }).sort({ createdAt: -1, _id: -1 }).lean(),
  ]);
  const typeShares = new Map();
  for (const c of cube) if (c.outcome === 'shared' && c.destination !== 'copy') typeShares.set(c.contentType, (typeShares.get(c.contentType) ?? 0) + c.n);
  return {
    user: {
      id: String(user._id),
      name: memberName(user),
      profilePicture: user.profile?.profilePicture ?? null,
      type: client ? 'client' : 'user',
      platform: latest?.platform ?? null,
      joinedAt: (user.createdAt ?? new Date(0)).toISOString(),
    },
    topContentType: topTypeOf([...typeShares].map(([t, s]) => ({ t, s }))),
    cube,
    history: history.map((e) => ({
      id: String(e._id),
      at: e.createdAt.toISOString(),
      contentId: `${e.contentType}:${e.contentId}`,
      title: e.contentTitle || (e.contentType === 'feed' ? 'Feed Post' : `${e.contentType}:${e.contentId}`),
      contentType: e.contentType,
      platform: e.platform,
      outcome: e.outcome,
      destination: e.destination,
    })),
    pagination: pageMeta(page, pageSize, cube.reduce((s, c) => s + c.n, 0)),
  };
};
