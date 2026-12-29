import mongoose from 'mongoose';

import env from '../config/env.js';
import Coach from '../models/coach.model.js';
import DailyUpdate from '../models/daily-update.model.js';
import EnrolledClient, {
  ENROLLMENT_SEATS_EXPR,
  currentEnrollmentOf,
  enrollmentLifecycle,
  enrollmentStatus,
  notEndedCutoff,
  unlocksPlan,
} from '../models/enrolled-client.model.js';
import User from '../models/user.model.js';
import WeeklyUpdate from '../models/weekly-update.model.js';
import { businessDayOf } from '../utils/business-date.js';
import { LOOKUP_STAGES, buildMatch, currentFirstStages, escapeRegex } from './enrolled-client.service.js';
import { QUEUE_FIELDS, isUnstarted, loadCoachPlanStates, loadMemberPlanStates } from './plan-queue.service.js';
import { ERROR_CODES, badRequest, notFound } from '../utils/errors.js';
import { pageMeta, pageParams } from '../utils/pagination.js';
import { getCoachCapacity } from './coach-capacity.service.js';
import { timezonesOfUsers } from './member-day.service.js';
import { timezoneOfUserId } from './user-timezone.service.js';
import { DEFAULT_USER_TIMEZONE, storageDayOf, userToday } from '../utils/user-timezone.js';

/** An image the app can load, or null — never a half-filled object. */
const toImageRef = (image) =>
  image?.url ? { url: image.url, storageKey: image.storageKey ?? null } : null;

/**
 * One coach's enrollments - the single definition shared by the Coach
 * Workspace dashboard (GET /api/coach/dashboard) and the Admin Portal coach
 * details (GET /api/admin/coaches/:id/clients), so the two never disagree.
 *
 * The relationship is the enrollment's own `coachId` reference; a user's
 * roles or the legacy coach fields never make someone a coach's client. The
 * counts reuse the admin list's status filters (enrolled-client.service.js
 * buildMatch, the query form of enrollmentStatus):
 *
 *   totalEnrollments - every non-deleted enrollment with the coach: started,
 *                      not started and ended alike (each coaching cycle counts),
 *                      counted in seats: a 4-person purchase counts 4 at once,
 *                      and its members, added later with 0 seats, add nothing.
 *   uniqueClients    - distinct members among those enrollments.
 *   activeClients    - status 'active': started, end date not passed.
 *   pendingClients   - status 'not_started' (bought, not started), excluding
 *                      any whose end date has already passed, and excluding
 *                      queued plans (plan-queue.service.js).
 *   queuedClients    - bought, not started, held back by another live plan of
 *                      the member: the coach starts it once that plan expires.
 *                      pendingClients + queuedClients = every unstarted plan.
 *   attention        - 0 for now; the attention rules are not defined yet.
 */
export const countCoachEnrollments = async (coachId, now = new Date(), planStates = null) => {
  const id = String(coachId);
  const notDeleted = { ...buildMatch({ coachId: id }, now), isDeleted: { $ne: true } };

  const [seatRows, clientRows, activeClients, endedClients, queue] = await Promise.all([
    EnrolledClient.aggregate([{ $match: notDeleted }, { $group: { _id: null, seats: { $sum: ENROLLMENT_SEATS_EXPR } } }]),
    // Counted in the database - the member ids never come back to Node.
    EnrolledClient.aggregate([{ $match: notDeleted }, { $group: { _id: '$userId' } }, { $count: 'n' }]),
    EnrolledClient.countDocuments(buildMatch({ coachId: id, status: 'active' }, now)),
    // Started, and the end date has passed: the cycle is over.
    EnrolledClient.countDocuments(buildMatch({ coachId: id, status: 'inactive' }, now)),
    // Only the unstarted plans: all the pending / queued split reads.
    planStates ?? loadCoachPlanStates(coachId, now, { unstartedOnly: true }),
  ]);
  // Unstarted plans, split by the queue rule - the same split the Clients
  // tab's Pending and Queued lists use, so a count always equals its list.
  const { pending: pendingClients, queued: queuedClients } = unstartedSplit(queue, now);

  return {
    totalEnrollments: seatRows[0]?.seats ?? 0,
    uniqueClients: clientRows[0]?.n ?? 0,
    activeClients,
    pendingClients,
    queuedClients,
    endedClients,
    attention: 0,
  };
};

/** The coach's unstarted plans as { pending: [docs], queued: [docs] } counts or lists. */
const unstartedPlans = ({ coachDocs, states }, now) => {
  const pending = [];
  const queued = [];
  for (const doc of coachDocs) {
    if (!isUnstarted(doc, now)) continue;
    (states.get(String(doc._id))?.lifecycle === 'queued' ? queued : pending).push(doc);
  }
  return { pending, queued };
};
const unstartedSplit = (queue, now) => {
  const { pending, queued } = unstartedPlans(queue, now);
  return { pending: pending.length, queued: queued.length };
};

/**
 * The signed-in coach's dashboard. The coach is resolved from the
 * authenticated user id; a coach id is never taken from the request.
 * Returns null when the user has no coach profile.
 */
export const getCoachDashboard = async (userId, now = new Date()) => {
  const coach = await Coach.findOne({ userId }, { _id: 1 }).lean();
  if (!coach) return null;
  const [{ totalEnrollments, activeClients, pendingClients, queuedClients }, needsAttention] = await Promise.all([
    countCoachEnrollments(coach._id, now),
    // The count alone: ranked without joining any member or plan.
    rankNeedsAttention(coach._id, now),
  ]);
  // The whole month's capacity left, not today's batch. Null: no monthly limit set.
  const { remainingCapacity } = await getCoachCapacity(coach._id, now);
  return {
    totalEnrollments,
    activeClients,
    pendingClients,
    // Bought during another live plan; not in pendingClients (plan-queue.service.js).
    queuedClients,
    // How many members Needs Attention lists (its `count`).
    attention: needsAttention.length,
    remainingMonthlySlots: remainingCapacity,
  };
};

/**
 * Needs Attention: the coach's clients who have stopped sending their Daily
 * or Weekly Updates. From the submissions themselves - a DailyUpdate exists
 * only once a day is submitted, a WeeklyUpdate counts only with status
 * "submitted" - never logins, profile edits or app activity.
 *
 * Who is checked: members whose enrollment with THIS coach (the token's coach;
 * the enrollment's own coachId) currently unlocks the plan (unlocksPlan: the
 * coach pressed Start and the last day is not over; not stopped, not deleted).
 * A member who has not started, has finished, was stopped or belongs to
 * another coach is not expected to submit here, so is never listed.
 *
 * Calendar days on each MEMBER's own calendar (their governing zone; one
 * batched lookup for all of them), never raw hours, so midnight and UTC never
 * shift anyone. Plan days are read as stored (storageDayOf). For each update
 * type:
 *
 *   reference day = the later of the last submitted day and the day the plan
 *                   was unlocked (the coach's Start) - a member is not late
 *                   for days before their plan began
 *   days since    = today - reference day, never below 0 (a future-dated
 *                   record counts as today, never as overdue)
 *   Daily pending  when days since >= 3: nothing submitted today or on the
 *                  two days before
 *   Weekly pending when days since >= 14: nothing submitted today or on the
 *                  thirteen days before
 *
 * So a member who never submitted is listed once their plan has been open
 * for 3 (Daily) / 14 (Weekly) days, and a new submission clears its own type
 * on the next read.
 */
export const NEEDS_ATTENTION_DAILY_DAYS = 3;
export const NEEDS_ATTENTION_WEEKLY_DAYS = 14;

const daysBetween = (fromDay, toDay) =>
  Math.max(0, Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000));

const laterDay = (a, b) => (!a ? b : !b ? a : a > b ? a : b);

/**
 * The latest submitted record per member, served from the
 * { clientId, [status], day } indexes ($sort + $group $first) - no history is
 * loaded into the app.
 */
const latestByClient = async (Model, extraMatch, dayField, userIds) => {
  const rows = await Model.aggregate([
    { $match: { clientId: { $in: userIds }, ...extraMatch } },
    { $sort: { clientId: 1, ...Object.fromEntries(Object.keys(extraMatch).map((k) => [k, 1])), [dayField]: -1 } },
    { $group: { _id: '$clientId', day: { $first: `$${dayField}` }, submittedAt: { $first: '$submittedAt' } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r]));
};

const updateState = (lastDay, unlockedDay, today, thresholdDays) => {
  const overdueDays = daysBetween(laterDay(lastDay, unlockedDay), today);
  return {
    pending: overdueDays >= thresholdDays,
    /** The last submitted business day (YYYY-MM-DD, IST), or null if never. */
    lastSubmittedDate: lastDay ?? null,
    daysSinceLastSubmission: lastDay ? daysBetween(lastDay, today) : null,
    /** Days counted toward the threshold (from the reference day). */
    overdueDays,
  };
};

/**
 * The coach's Needs Attention list, ranked: one entry per member, both-overdue
 * first, then the longest overdue, member id last. Each entry is the light
 * enrollment ({ key, doc, tz, daily, weekly }); needsAttentionOfCoach turns a
 * page of them into Clients rows (the shape GET /coach/clients returns, so the
 * app opens Client Details from it) plus `daily` and `weekly`.
 */
const rankNeedsAttention = async (coachId, now) => {
  const docs = await EnrolledClient.find(
    {
      coachId: new mongoose.Types.ObjectId(String(coachId)),
      isDeleted: { $ne: true },
      hasStarted: true,
      stoppedAt: null,
      // A day wider than IST's cutoff: a member west of India may still be
      // on a last day IST has left. unlocksPlan below decides per member.
      endDate: { $gte: notEndedCutoff(new Date(now.getTime() - 86_400_000)) },
    },
    QUEUE_FIELDS,
  ).lean();
  // One per member: the enrollment unlocking their plan now (legacy overlaps
  // keep the one currentEnrollmentOf picks) - on the member's own day.
  const zones = await timezonesOfUsers(docs.map((d) => d.userId), now);
  const tzOf = (userId) => zones.get(String(userId)) ?? DEFAULT_USER_TIMEZONE;
  const byUser = new Map();
  for (const doc of docs) {
    const tz = tzOf(doc.userId);
    if (!unlocksPlan(doc, now, tz)) continue;
    const key = String(doc.userId);
    const other = byUser.get(key);
    byUser.set(key, other ? currentEnrollmentOf([other, doc], now, tz) : doc);
  }
  if (byUser.size === 0) return [];

  const userIds = [...byUser.values()].map((d) => d.userId);
  const [daily, weekly] = await Promise.all([
    latestByClient(DailyUpdate, {}, 'date', userIds),
    latestByClient(WeeklyUpdate, { status: 'submitted' }, 'reportDate', userIds),
  ]);

  const entries = [];
  for (const [key, doc] of byUser) {
    const tz = tzOf(doc.userId);
    const today = userToday(now, tz);
    // The coach's Start is an instant (the member's day of it); a plan
    // without one opens on its stored first day.
    const unlockedDay = doc.startedAt ? userToday(doc.startedAt, tz) : storageDayOf(doc.startDate);
    const lastWeekly = weekly.get(key);
    const entry = {
      key,
      doc,
      tz,
      daily: updateState(daily.get(key)?.day, unlockedDay, today, NEEDS_ATTENTION_DAILY_DAYS),
      weekly: {
        ...updateState(lastWeekly?.day, unlockedDay, today, NEEDS_ATTENTION_WEEKLY_DAYS),
        lastSubmittedAt: lastWeekly?.submittedAt ? new Date(lastWeekly.submittedAt).toISOString() : null,
      },
    };
    if (entry.daily.pending || entry.weekly.pending) entries.push(entry);
  }
  for (const e of entries) {
    e.both = Number(e.daily.pending && e.weekly.pending);
    e.weight = (e.daily.pending ? e.daily.overdueDays : 0) + (e.weekly.pending ? e.weekly.overdueDays : 0);
  }
  return entries.sort(byAttention);
};

/** Both overdue first, then the heaviest, the member id last: one entry per member, so the order is total. */
const byAttention = (a, b) => b.both - a.both || b.weight - a.weight || a.key.localeCompare(b.key);

/**
 * A Needs Attention cursor: the last entry's sort key (`both_weight_memberId`).
 * Keyset, not offset: a member who submits an update leaves the list, and an
 * offset would then skip whoever moved up into the gap.
 */
const encodeAttentionCursor = (e) => `${e.both}_${e.weight}_${e.key}`;
const decodeAttentionCursor = (cursor) => {
  const m = /^([01])_(\d{1,9})_([0-9a-f]{24})$/.exec(String(cursor));
  if (!m) throw badRequest(ERROR_CODES.VALIDATION_ERROR, 'cursor is invalid');
  return { both: Number(m[1]), weight: Number(m[2]), key: m[3] };
};

/**
 * One page ([skip], [limit]) of the coach's Needs Attention list, and how
 * many members the whole list holds.
 *
 * ponytail: the ranking (overdue days on each member's own calendar, from
 * their latest Daily / Weekly submission) is worked out in Node over the
 * coach's live plans - projected fields only, two indexed $group reads - and
 * only the page is joined to users, plans and submissions. Ceiling: one read
 * of the coach's live roster per page (bounded by their active clients).
 * Upgrade: store each member's last submission day on the enrollment and
 * rank in Mongo.
 */
export const needsAttentionOfCoach = async (coachId, now = new Date(), { skip = 0, limit = Infinity, cursor } = {}) => {
  const ranked = await rankNeedsAttention(coachId, now);
  // Only ever a position inside this coach's own ranking: a cursor cannot
  // reach another coach's members.
  const after = cursor ? decodeAttentionCursor(cursor) : null;
  const rest = after ? ranked.filter((e) => byAttention(after, e) < 0) : ranked.slice(skip);
  const page = rest.slice(0, limit);
  const nextCursor = rest.length > page.length ? encodeAttentionCursor(page[page.length - 1]) : null;
  const joined = page.length
    ? await EnrolledClient.aggregate([
      { $match: { _id: { $in: page.map((e) => e.doc._id) } } },
      ...LOOKUP_STAGES,
      SUBMITTED_QUESTIONNAIRE_LOOKUP,
      SUBMITTED_BODY_METRICS_LOOKUP,
    ])
    : [];
  const byId = new Map(joined.map((d) => [String(d._id), d]));
  const clients = [];
  for (const e of page) {
    const doc = byId.get(String(e.doc._id));
    if (doc) clients.push({ ...toWorkspaceClientRow(doc, now, e.tz), daily: e.daily, weekly: e.weekly });
  }
  return { total: ranked.length, clients, nextCursor };
};

/**
 * GET /api/coach/needs-attention for the signed-in coach - the coach comes
 * from the token, never the request. 25 members a page ([params].page);
 * `count` is the whole list. Null when the user has no coach profile.
 */
export const getNeedsAttentionForCoachUser = async (userId, now = new Date(), params = {}) => {
  const coach = await Coach.findOne({ userId }, { _id: 1 }).lean();
  if (!coach) return null;
  const { page, pageSize, skip } = pageParams(params);
  const cursor = params.cursor ? String(params.cursor) : undefined;
  const { total, clients, nextCursor } = await needsAttentionOfCoach(coach._id, now, { skip, limit: pageSize, cursor });
  return {
    timezone: env.businessTimezone,
    today: businessDayOf(now),
    thresholds: { dailyDays: NEEDS_ATTENTION_DAILY_DAYS, weeklyDays: NEEDS_ATTENTION_WEEKLY_DAYS },
    count: total,
    clients,
    // hasMore follows the rows actually left after this page (by cursor when
    // one was sent, else by page number); nextCursor continues from here.
    pagination: { ...pageMeta(page, pageSize, total), hasMore: nextCursor !== null },
    nextCursor,
  };
};

/** One enrollment row for the admin coach details: who, which plan, when, status. */
const toCoachClientRow = (doc, now) => ({
  enrollmentId: String(doc._id),
  legacyEnrollmentId: doc.legacy?.enrollmentId ?? null,
  coachId: doc.coachId ? String(doc.coachId) : null,
  status: enrollmentStatus(doc, now),
  hasStarted: Boolean(doc.hasStarted),
  enrollDate: doc.enrollDate ? doc.enrollDate.toISOString() : null,
  startDate: doc.startDate ? doc.startDate.toISOString() : null,
  endDate: doc.endDate ? doc.endDate.toISOString() : null,
  // The same plan days as YYYY-MM-DD (stored IST days; docs/timezone.md).
  startDay: doc.startDate ? storageDayOf(doc.startDate) : null,
  endDay: doc.endDate ? storageDayOf(doc.endDate) : null,
  user: doc.user
    ? {
        id: String(doc.user._id),
        name: doc.user.profile?.name ?? null,
        phone: doc.user.phone?.normalized ?? null,
        email: doc.user.profile?.email ?? null,
        legacyUserId: doc.user.legacy?.userId ?? null,
        accountDeleted: doc.user.accountDeleted === true,
      }
    : { id: String(doc.userId), name: null, phone: null, email: null, legacyUserId: null, accountDeleted: false },
  plan: doc.plan
    ? { id: String(doc.plan._id), name: doc.plan.name ?? null, legacyPackageId: doc.plan.legacy?.packageId ?? null }
    : { id: String(doc.planId), name: null, legacyPackageId: null },
});

/**
 * One client row for the Coach Workspace: who they are, which plan they are
 * on, and where that cycle stands.
 *
 * Keyed by `enrollmentId`, not by user: a member who enrolls with the same
 * coach twice has two cycles, and every screen below this one is scoped to one
 * of them. The relationship itself is the enrollment's own `coachId` - a user's
 * roles never make them somebody's client.
 */
const toWorkspaceClientRow = (doc, now, timeZone = DEFAULT_USER_TIMEZONE, queueState = null) => ({
  enrollmentId: String(doc._id),
  // On the member's own day ([timeZone]). A queued plan reads 'queued' in
  // both: bought during another live plan, not startable until it expires.
  status: queueState?.lifecycle === 'queued' ? 'queued' : enrollmentStatus(doc, now, timeZone),
  /** not_started | queued | scheduled | active | completed | stopped (enrollmentLifecycle + plan-queue.service.js). */
  lifecycle: queueState?.lifecycle === 'queued' ? 'queued' : enrollmentLifecycle(doc, now, timeZone),
  /** A pending plan that was queued: when the plan holding it back expired; else null. */
  transitionedAt: queueState?.transitionedAt ? queueState.transitionedAt.toISOString() : null,
  hasStarted: Boolean(doc.hasStarted),
  enrollDate: doc.enrollDate ? doc.enrollDate.toISOString() : null,
  startDate: doc.startDate ? doc.startDate.toISOString() : null,
  /** The scheduled last day - a stop never moves it (stoppedAt is the actual end). */
  endDate: doc.endDate ? doc.endDate.toISOString() : null,
  // The same plan days as YYYY-MM-DD (stored IST days; docs/timezone.md).
  startDay: doc.startDate ? storageDayOf(doc.startDate) : null,
  endDay: doc.endDate ? storageDayOf(doc.endDate) : null,
  stoppedAt: doc.stoppedAt ? doc.stoppedAt.toISOString() : null,
  client: {
    userId: doc.user ? String(doc.user._id) : String(doc.userId),
    // The zone this client's days are judged in (status / lifecycle above).
    timezone: timeZone,
    name: doc.user?.profile?.name ?? null,
    profilePicture: doc.user?.profile?.profilePicture ?? null,
    phone: doc.user?.phone?.normalized ?? null,
    email: doc.user?.profile?.email ?? null,
  },
  plan: {
    id: doc.plan ? String(doc.plan._id) : (doc.planId ? String(doc.planId) : null),
    name: doc.plan?.name ?? null,
    durationWeeks: doc.plan?.durationWeeks ?? null,
    image: toImageRef(doc.plan?.image),
  },
  // Whether the member has submitted this cycle's questionnaire (status
  // "submitted" - a draft does not count). Drives Client Details' attention dot.
  questionnaireSubmitted: (doc.submittedQuestionnaires?.length ?? 0) > 0,
  // Whether this cycle's Body Metrics are submitted (drafts do not count).
  bodyMetricsSubmitted: (doc.submittedBodyMetrics?.length ?? 0) > 0,
});

/** Joins only this enrollment's SUBMITTED Body Metrics (one at most, by the unique index). */
const SUBMITTED_BODY_METRICS_LOOKUP = {
  $lookup: {
    from: 'bodymetrics',
    let: { enrollmentId: '$_id', userId: '$userId' },
    pipeline: [
      {
        $match: {
          $expr: { $and: [{ $eq: ['$enrollmentId', '$$enrollmentId'] }, { $eq: ['$userId', '$$userId'] }] },
          status: 'submitted',
        },
      },
      { $project: { _id: 1 } },
      { $limit: 1 },
    ],
    as: 'submittedBodyMetrics',
  },
};

/** Joins only this enrollment's SUBMITTED questionnaire (one at most, by the unique index). */
const SUBMITTED_QUESTIONNAIRE_LOOKUP = {
  $lookup: {
    from: 'questionnaires',
    let: { enrollmentId: '$_id', userId: '$userId' },
    pipeline: [
      {
        $match: {
          $expr: { $and: [{ $eq: ['$enrollmentId', '$$enrollmentId'] }, { $eq: ['$userId', '$$userId'] }] },
          status: 'submitted',
        },
      },
      { $project: { _id: 1 } },
      { $limit: 1 },
    ],
    as: 'submittedQuestionnaires',
  },
};

/** The India (business) calendar day of an instant, for the "Recent" order. */
// Memoized per row: a sort compares each row ~log n times, and the rows are
// fresh objects on every read, so the WeakMap holds nothing past the request.
const recentDays = new WeakMap();
const recentDayOf = (doc) => {
  let day = recentDays.get(doc);
  if (day === undefined) {
    day = doc.enrollDate ? businessDayOf(new Date(doc.enrollDate)) : '';
    recentDays.set(doc, day);
  }
  return day;
};
const ms = (value) => (value ? new Date(value).getTime() : 0);

/**
 * "Sort: Recent": enrollDate as an India calendar day, newest first; within
 * one day by when the record was created, newest first; then [tie]. The day
 * comes first because an admin enrollment's enrollDate is a calendar day
 * (midnight IST) while app and group purchases carry the purchase instant - so
 * a client added by an admin later the same day still lists above that day's
 * earlier purchases, and a backdated admin enrollment keeps its entered day.
 */
const byRecent = (a, b, tie) =>
  recentDayOf(b) > recentDayOf(a) ? 1
    : recentDayOf(b) < recentDayOf(a) ? -1
      : ms(b.createdAt) - ms(a.createdAt) || tie(a, b);

/**
 * The Pending list's order: plans that just moved Queued -> Pending first,
 * the most recently transitioned first (whatever their purchase dates), then
 * every other pending plan by "Recent"; enrollment id last, so the order is
 * total and pages never repeat or skip a plan.
 */
const byPendingPriority = (states) => (a, b) => {
  const ta = ms(states.get(String(a._id))?.transitionedAt);
  const tb = ms(states.get(String(b._id))?.transitionedAt);
  if (ta || tb) {
    if (tb !== ta) return tb - ta;
  }
  return byRecent(a, b, (x, y) => String(x._id).localeCompare(String(y._id)));
};

/**
 * Which enrollment stands for a member on the All list: a live plan (active,
 * or started with Day 1 ahead), else a pending one (a just-transitioned one
 * first, then the newest purchase), else a queued one (held back by a plan
 * with another coach), else the newest ended / stopped cycle. A paid plan
 * waiting to start is never hidden behind an older, finished cycle.
 */
const ROW_RANK = { active: 0, scheduled: 0, not_started: 1, queued: 2 };
const currentOfMember = (docs, states, now) => {
  const rank = (d) => {
    const lifecycle = states.get(String(d._id))?.lifecycle;
    if (lifecycle === 'not_started' && !isUnstarted(d, now)) return 3;
    return ROW_RANK[lifecycle] ?? 3;
  };
  const newest = (a, b) => ms(b.enrollDate) - ms(a.enrollDate) || ms(b.createdAt) - ms(a.createdAt) || String(b._id).localeCompare(String(a._id));
  return [...docs].sort((a, b) => rank(a) - rank(b) || (rank(a) === 1 ? byPendingPriority(states)(a, b) : newest(a, b)))[0];
};

/**
 * The signed-in coach's own clients.
 *
 * Without [params.status] ("All"): one row per MEMBER, carrying the
 * enrollment that stands for them (currentOfMember) and how many enrollments
 * they have with this coach; earlier cycles stay reachable through
 * getClientEnrollmentsForCoachUser. Paging and `pagination.total` count
 * people, ordered by "Sort: Recent" (byRecent), userId breaking ties.
 *
 * With status 'pending' or 'queued': one row per ENROLLMENT in that state
 * (plan-queue.service.js) - a member with two plans waiting has two rows, so
 * no bought plan is ever hidden by the grouping - and `pagination.total`
 * equals summary.pending / summary.queued (with no search). Pending is
 * ordered by byPendingPriority, Queued by "Recent".
 *
 * With status 'active', 'expired' or 'stopped': the All rows whose cycle is
 * live (active or Day 1 ahead), over (completed) or stopped by the coach.
 * [params.sort] 'name' or 'planStart' reorders any list (rowOrder). Search,
 * status and sort apply to the whole roster before the page (25 rows,
 * utils/pagination.js) is cut; `summary` is sent on page 1 only.
 *
 * Every state is on the member's own day (their timezone), worked out on this
 * read: a queued plan is pending from the member's midnight after the live
 * plan's last day, with nobody needing to act or have the app open.
 *
 * The coach is resolved from the authenticated user id - a coach id is never
 * taken from the request, so a coach can only ever read their own clients.
 * Returns null when the user has no coach profile.
 */
export const getClientsForCoachUser = async (userId, params = {}, now = new Date()) => {
  const coach = await Coach.findOne({ userId }, { _id: 1 }).lean();
  if (!coach) return null;

  const { page, pageSize, skip } = pageParams(params);
  const term = String(params.search ?? '').trim();
  const status = params.status ?? null;
  const sort = params.sort ?? 'recent';
  const perPlan = status === 'pending' || status === 'queued';

  // ponytail: a plan's state (pending / queued, which cycle stands for a
  // member) is derived on every read from the member's other plans and their
  // own timezone - never stored - so the rows are filtered and ordered in Node
  // over the coach's roster, read with QUEUE_FIELDS only (Pending / Queued:
  // just the unstarted plans). Only the page's 25 rows are joined. Ceiling,
  // per page: one projected roster read (plus the members' started plans and
  // timezones), and one User read over every roster member when searching
  // (regex on name/phone) or for sort=name (the search's read serves both).
  // Upgrade:
  // persist the lifecycle and queue state (a day-rollover job), denormalise
  // the member name onto the enrollment, and page with $sort/$skip in Mongo.
  const queue = await loadCoachPlanStates(coach._id, now, { unstartedOnly: perPlan });
  const { coachDocs, states, zones } = queue;

  // Searched on the member (name or phone) in the database, before paging.
  let matches = () => true;
  let foundUsers = null;
  if (term !== '' && coachDocs.length) {
    const rx = new RegExp(escapeRegex(term), 'i');
    // With the names: sort=name then needs no second User read.
    foundUsers = await User.find(
      { _id: { $in: [...new Set(coachDocs.map((d) => String(d.userId)))] }, $or: [{ 'profile.name': rx }, { 'phone.normalized': rx }] },
      { 'profile.name': 1 },
    ).lean();
    const ids = new Set(foundUsers.map((u) => String(u._id)));
    matches = (doc) => ids.has(String(doc.userId));
  }

  let rows;
  if (perPlan) {
    rows = unstartedPlans(queue, now)[status].filter(matches);
  } else {
    const byMember = new Map();
    for (const d of coachDocs) {
      if (!matches(d)) continue;
      const key = String(d.userId);
      if (!byMember.has(key)) byMember.set(key, []);
      byMember.get(key).push(d);
    }
    rows = [...byMember.values()].map((docs) => currentOfMember(docs, states, now));
    // Active / Expired / Stopped: the member's row in that state.
    const wanted = ROW_FILTERS[status];
    if (wanted) rows = rows.filter((d) => wanted.includes(states.get(String(d._id))?.lifecycle));
  }
  rows.sort(await rowOrder(sort, status, rows, states, foundUsers));

  const total = rows.length;
  const pageDocs = rows.slice(skip, skip + pageSize);
  const pageIds = pageDocs.map((d) => d._id);
  const pageUsers = [...new Set(pageDocs.map((d) => String(d.userId)))].map((id) => new mongoose.Types.ObjectId(id));
  // Joins and per-member counts run on the page only; the summary on page 1.
  const [summary, joined, cycles] = await Promise.all([
    page === 1 ? countCoachEnrollments(coach._id, now, queue) : null,
    pageIds.length
      ? EnrolledClient.aggregate([
        { $match: { _id: { $in: pageIds } } },
        ...LOOKUP_STAGES,
        SUBMITTED_QUESTIONNAIRE_LOOKUP,
        SUBMITTED_BODY_METRICS_LOOKUP,
      ])
      : [],
    pageUsers.length
      ? EnrolledClient.aggregate([
        { $match: { coachId: coach._id, userId: { $in: pageUsers }, isDeleted: { $ne: true } } },
        { $group: { _id: '$userId', n: { $sum: 1 } } },
      ])
      : [],
  ]);
  const byId = new Map(joined.map((d) => [String(d._id), d]));
  const counts = new Map(cycles.map((c) => [String(c._id), c.n]));

  return {
    // The whole roster's counts, on page 1 only (null on later pages - the
    // app keeps page 1's).
    summary: summary && {
      // Enrollments (coaching cycles); uniqueClients counts the people.
      total: summary.totalEnrollments,
      uniqueClients: summary.uniqueClients,
      active: summary.activeClients,
      pending: summary.pendingClients,
      queued: summary.queuedClients,
      ended: summary.endedClients,
    },
    // Rows matching the query (search and status) - what the list pages over.
    pagination: pageMeta(page, pageSize, total),
    clients: pageDocs
      .map((d) => byId.get(String(d._id)))
      .filter(Boolean)
      .map((doc) => ({
        ...toWorkspaceClientRow(doc, now, zones.get(String(doc.userId)) ?? DEFAULT_USER_TIMEZONE, states.get(String(doc._id))),
        enrollmentCount: counts.get(String(doc.userId)) ?? 1,
      })),
  };
};

/** The All roster narrowed to one state of the member's row (its lifecycle). */
const ROW_FILTERS = { active: ['active', 'scheduled'], expired: ['completed'], stopped: ['stopped'] };

const byRowId = (a, b) => String(a._id).localeCompare(String(b._id));

/**
 * The order of the Clients rows for [sort]: 'recent' (the default - Pending by
 * byPendingPriority, everything else by "Recent"), 'name' (A-Z, case
 * ignored) or 'planStart' (earliest first day first, not started last). The
 * row's enrollment id breaks every tie, so pages never repeat or skip a row.
 */
const rowOrder = async (sort, status, rows, states, knownUsers = null) => {
  if (sort === 'name') {
    // The search already read these members' names (knownUsers); else one read.
    const users = knownUsers ?? (rows.length
      ? await User.find({ _id: { $in: [...new Set(rows.map((d) => String(d.userId)))] } }, { 'profile.name': 1 }).lean()
      : []);
    const names = new Map(users.map((u) => [String(u._id), (u.profile?.name ?? '').trim()]));
    const name = (d) => names.get(String(d.userId)) ?? '';
    return (a, b) => name(a).localeCompare(name(b), 'en', { sensitivity: 'base' }) || byRowId(a, b);
  }
  if (sort === 'planStart') {
    const start = (d) => (d.startDate ? ms(d.startDate) : Number.MAX_SAFE_INTEGER);
    return (a, b) => start(a) - start(b) || byRowId(a, b);
  }
  if (status === 'pending') return byPendingPriority(states);
  if (status === 'queued') return (a, b) => byRecent(a, b, byRowId);
  return (a, b) => byRecent(a, b, (x, y) => String(x.userId).localeCompare(String(y.userId)));
};

/**
 * One member's enrollment history with the signed-in coach: every
 * non-deleted enrollment of [clientUserId] assigned to THIS coach,
 * current/latest first, older ones after (currentFirstStages). Enrollments the
 * member has with other coaches are never included.
 *
 * Each entry has the same shape as a Clients row (so the app can open any
 * cycle in Client Details), plus its coach and `isCurrent`: the member's
 * current enrollment by the plan-access rule (currentEnrollmentOf - a plan
 * the coach started and that has not expired), never by dates alone. It
 * leads the list; a bought plan not started is never current.
 *
 * Returns null when the user has no coach profile; 404 when the member has no
 * enrollment with this coach (or the id is not a valid id).
 */
export const getClientEnrollmentsForCoachUser = async (userId, clientUserId, now = new Date()) => {
  const coach = await Coach.findOne({ userId }, { _id: 1 }).lean();
  if (!coach) return null;

  const notFoundError = notFound(ERROR_CODES.ENROLLED_CLIENT_NOT_FOUND, 'This member is not one of your clients');
  if (!mongoose.isValidObjectId(clientUserId)) throw notFoundError;
  // A deleted account is no longer anyone's client (its enrollments remain
  // transaction records, which coaches do not read).
  if (!(await User.exists({ _id: clientUserId }))) throw notFoundError;

  const docs = await EnrolledClient.aggregate([
    {
      $match: {
        coachId: coach._id,
        userId: new mongoose.Types.ObjectId(clientUserId),
        isDeleted: { $ne: true },
      },
    },
    ...currentFirstStages(now),
    ...LOOKUP_STAGES,
    SUBMITTED_QUESTIONNAIRE_LOOKUP,
    SUBMITTED_BODY_METRICS_LOOKUP,
  ]);
  if (docs.length === 0) throw notFoundError;

  // "Current" and each cycle's status on the member's own day; a plan bought
  // during another live plan (any coach) reads 'queued' (plan-queue.service.js).
  const timeZone = await timezoneOfUserId(clientUserId, now);
  const states = await loadMemberPlanStates(clientUserId, now, timeZone);
  const current = currentEnrollmentOf(docs, now, timeZone);
  const ordered = current ? [current, ...docs.filter((d) => d !== current)] : docs;
  const enrollments = ordered.map((doc) => {
    const row = toWorkspaceClientRow(doc, now, timeZone, states.get(String(doc._id)));
    return {
      ...row,
      coach: doc.coach ? { id: String(doc.coach._id), name: doc.coach.user?.profile?.name ?? null } : null,
      isCurrent: doc === current,
    };
  });
  return { client: enrollments[0].client, enrollments };
};

/**
 * Admin: a coach's statistics (page 1 only) and their non-deleted
 * enrollments, newest first, 25 a page ([params].page; utils/pagination.js). Several enrollments
 * of one member are all kept - they are separate coaching cycles;
 * `uniqueClients` counts the people. Sorted and cut in Mongo before the
 * joins, so only the page's rows are joined.
 * Returns null when there is no such coach.
 */
export const getCoachClients = async (coachId, params = {}, now = new Date()) => {
  if (!mongoose.isValidObjectId(coachId)) return null;
  const coach = await Coach.findById(coachId, { _id: 1 }).lean();
  if (!coach) return null;

  const { page, pageSize, skip } = pageParams(params);
  const match = { coachId: coach._id, isDeleted: { $ne: true } };
  const [summary, total, docs] = await Promise.all([
    // The whole coach's statistics, on page 1 only (null on later pages - the
    // portal keeps page 1's), so paging never re-runs them.
    page === 1 ? countCoachEnrollments(coach._id, now) : null,
    EnrolledClient.countDocuments(match),
    EnrolledClient.aggregate([
      { $match: match },
      { $sort: { enrollDate: -1, _id: 1 } },
      { $skip: skip },
      { $limit: pageSize },
      ...LOOKUP_STAGES,
    ]),
  ]);

  return {
    coachId: String(coach._id),
    summary,
    enrollments: docs.map((doc) => toCoachClientRow(doc, now)),
    pagination: pageMeta(page, pageSize, total),
  };
};

export default {
  countCoachEnrollments,
  getCoachDashboard,
  getCoachClients,
  getClientsForCoachUser,
  getClientEnrollmentsForCoachUser,
  getNeedsAttentionForCoachUser,
};
