import EnrolledClient, { currentEnrollmentOf, enrollmentStatus } from '../models/enrolled-client.model.js';
import { PLAN_CURRENCY } from '../models/gogetfit-plan.model.js';
import { DEFAULT_USER_TIMEZONE } from '../utils/user-timezone.js';
import { toMemberCoach } from './coach.service.js';
import { toMemberPlan } from './gogetfit-plan.service.js';
import { QUEUE_FIELDS, memberPlanStates } from './plan-queue.service.js';
import { pageMeta, pageParams } from '../utils/pagination.js';
import { storageDayOf } from '../utils/user-timezone.js';

/**
 * The member's own coaching history: every plan they have bought, newest first.
 *
 * Deliberately separate from the admin enrolled-client service. That one joins
 * the member, the coupon and the legacy block for a sales screen; this one is
 * what a member may see about themselves — their plan, their coach, their
 * dates and what they paid, and nothing about anyone else.
 *
 * Scoped by the caller's own id in the query itself, so there is no parameter a
 * client could use to read another member's purchases.
 */

const iso = (date) => (date ? new Date(date).toISOString() : null);

/**
 * One enrollment as the member sees it. The coach and the plan are served in
 * the same shapes `GET /coaches` and `GET /coaches/:id/plans` use, so the app
 * parses them with the models it already has.
 */
export const toMemberEnrollment = (doc, now = new Date(), timeZone = DEFAULT_USER_TIMEZONE) => ({
  id: String(doc._id),
  status: enrollmentStatus(doc, now, timeZone),
  plan: doc.planId && typeof doc.planId === 'object' ? toMemberPlan(doc.planId) : null,
  coach:
    doc.coachId && typeof doc.coachId === 'object'
      ? toMemberCoach(doc.coachId, doc.coachId.userId)
      : null,

  enrollDate: iso(doc.enrollDate),
  startDate: iso(doc.startDate),
  endDate: iso(doc.endDate),
  /** The plan days as yyyy-mm-dd (decoded from the IST-midnight storage). Prefer these to the instants. */
  startDay: storageDayOf(doc.startDate),
  endDay: storageDayOf(doc.endDate),
  hasStarted: Boolean(doc.hasStarted),
  /** When the coach stopped this plan for good (status 'stopped'), else null. */
  stoppedAt: iso(doc.stoppedAt),
  /** Status 'queued' only (listMemberEnrollments): the last day of the live plan it waits for. */
  currentPlanEndDay: null,

  payment: {
    /** What was actually charged, in whole rupees. */
    amount: doc.payment?.amount ?? null,
    currency: doc.payment?.currency ?? PLAN_CURRENCY,
    originalAmount: doc.payment?.originalAmount ?? null,
    discountPercent: doc.payment?.discountPercent ?? null,
    status: doc.payment?.status ?? null,
    paidAt: iso(doc.payment?.paidAt),
    /** The gateway reference, so a member can quote it to support. */
    reference: doc.payment?.transactionId ?? null,
  },

  createdAt: iso(doc.createdAt),
});

const POPULATE = [
  { path: 'planId' },
  { path: 'coachId', populate: { path: 'userId', select: 'profile.name profile.gender profile.city profile.email phone' } },
];

/**
 * Every enrollment the member owns, newest purchase first.
 *
 * Soft-deleted rows are left out: they are an admin correction, not something
 * the member bought. Everything else is kept, including expired cycles — the
 * history is the point. Status and "current" are on the member's day
 * ([timeZone]: their governing zone; Asia/Kolkata by default).
 */
export const listMemberEnrollments = async (userId, now = new Date(), timeZone = DEFAULT_USER_TIMEZONE) => {
  const docs = await EnrolledClient.find({ userId, isDeleted: { $ne: true } })
    .sort({ enrollDate: -1, createdAt: -1, _id: -1 })
    .populate(POPULATE)
    .lean();

  // Queued: bought while another plan of the member is live on their own day
  // - the same rule (and the same code) as the coach's Queued list and the
  // Start refusal (plan-queue.service.js). Derived on every read, never
  // stored: it turns back to not_started at the member's midnight after the
  // live plan's last day, or the moment the coach stops that plan.
  const states = memberPlanStates(docs, now, timeZone);
  const liveDoc = docs.find((d) => ['active', 'scheduled'].includes(states.get(String(d._id))?.lifecycle));
  const enrollments = docs.map((doc) => {
    const row = toMemberEnrollment(doc, now, timeZone);
    if (states.get(String(doc._id))?.lifecycle !== 'queued') return row;
    return {
      ...row,
      status: 'queued',
      // The last day (yyyy-mm-dd) of the plan it waits for; the coach can
      // start this one from the member's next day.
      currentPlanEndDay: liveDoc ? storageDayOf(liveDoc.endDate) : null,
    };
  });
  const currentDoc = currentEnrollmentOf(docs, now, timeZone);

  return {
    enrollments,
    total: enrollments.length,
    /**
     * The one the app treats as "my current plan" - the same pick as the plan
     * access (currentEnrollmentOf): the plan the coach started and that has
     * not expired. Never the newest purchase as such: a plan bought during
     * another, or after it, is not current until the coach starts it.
     */
    current: currentDoc ? enrollments[docs.indexOf(currentDoc)] : null,
  };
};

/**
 * One page (25) of the member's history for My Orders, in the same order and
 * row shape as listMemberEnrollments. Only the page's rows are read in full;
 * the queue state ('queued') is worked out against the member's STARTED plans,
 * read with QUEUE_FIELDS only - the one input memberPlanStates needs besides
 * the row itself (a plan can only be held back by a started one). `current`
 * is not part of this answer: the full read above stays the source for it.
 */
export const listMemberEnrollmentsPage = async (userId, params = {}, now = new Date(), timeZone = DEFAULT_USER_TIMEZONE) => {
  const { page, pageSize, skip } = pageParams(params);
  const filter = { userId, isDeleted: { $ne: true } };
  const [docs, total, started] = await Promise.all([
    EnrolledClient.find(filter)
      .sort({ enrollDate: -1, createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(pageSize)
      .populate(POPULATE)
      .lean(),
    EnrolledClient.countDocuments(filter),
    EnrolledClient.find({ ...filter, hasStarted: true }, QUEUE_FIELDS)
      .sort({ enrollDate: -1, createdAt: -1, _id: -1 })
      .lean(),
  ]);

  const onPage = new Set(docs.map((d) => String(d._id)));
  const states = memberPlanStates([...docs, ...started.filter((d) => !onPage.has(String(d._id)))], now, timeZone);
  const liveDoc = started.find((d) => ['active', 'scheduled'].includes(states.get(String(d._id))?.lifecycle));
  const enrollments = docs.map((doc) => {
    const row = toMemberEnrollment(doc, now, timeZone);
    if (states.get(String(doc._id))?.lifecycle !== 'queued') return row;
    return { ...row, status: 'queued', currentPlanEndDay: liveDoc ? storageDayOf(liveDoc.endDate) : null };
  });

  return { enrollments, total, pagination: pageMeta(page, pageSize, total) };
};

/**
 * The member's current coach — the coach on their active enrollment.
 *
 * Null when there is no active enrollment, which is a normal state (never
 * bought, or the last plan has ended) and not an error.
 */
export const getMemberCoach = async (userId, now = new Date(), timeZone = DEFAULT_USER_TIMEZONE) => {
  const { current } = await listMemberEnrollments(userId, now, timeZone);
  if (!current?.coach) return null;
  return { coach: current.coach, enrollment: { id: current.id, endDate: current.endDate, plan: current.plan } };
};
