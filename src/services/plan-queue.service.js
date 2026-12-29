import EnrolledClient, { enrollmentLifecycleOnDay, notEndedCutoff } from '../models/enrolled-client.model.js';
import { addCalendarDays } from '../utils/business-date.js';
import { startOfUserDay, storageDayOf, userToday } from '../utils/user-timezone.js';
import { timezonesOfUsers } from './member-day.service.js';

/**
 * Queued plans - derived, never stored.
 *
 * A plan the member bought and the coach has not started is
 *   - QUEUED  while another plan of the same member is live on the member's
 *             own day (lifecycle active or scheduled - exactly the plans that
 *             make coach Start refuse, livePlanOf in plan-lifecycle.service.js),
 *             whichever coach that plan is with;
 *   - PENDING otherwise: the coach may start it.
 *
 * Nothing is written when a plan "moves": the state is worked out from the
 * enrollments and the member's timezone on every read, so it is right at the
 * member's own midnight after the live plan's last day (or the instant the
 * coach stops it), even when nobody has the app open - no scheduled job.
 *
 * A pending plan that was queued at some point carries `transitionedAt`: the
 * instant the plan that held it back expired. The coach's Pending list puts
 * those first, most recently transitioned first (coach-dashboard.service.js).
 */

/** The fields every queue decision reads - lists load only these. */
export const QUEUE_FIELDS = {
  userId: 1,
  coachId: 1,
  hasStarted: 1,
  startDate: 1,
  endDate: 1,
  startedAt: 1,
  stoppedAt: 1,
  isDeleted: 1,
  enrollDate: 1,
  createdAt: 1,
};

/**
 * A bought plan that is not started - the coach's "Pending" rule
 * (buildMatch status not_started, end date not passed), before queueing.
 */
export const isUnstarted = (doc, now = new Date()) =>
  !doc.isDeleted && !doc.hasStarted && (!doc.endDate || new Date(doc.endDate) >= notEndedCutoff(now));

/**
 * The instant a started plan stops being live for the member: when the coach
 * stopped it, else the member's midnight after its last day (the moment
 * enrollmentLifecycle turns it 'completed' in [timeZone]). Null without dates.
 */
export const planExpiryOf = (doc, timeZone) => {
  if (doc.stoppedAt) return new Date(doc.stoppedAt);
  if (!doc.endDate) return null;
  return startOfUserDay(addCalendarDays(storageDayOf(doc.endDate), 1), timeZone);
};

const time = (value) => (value ? new Date(value).getTime() : 0);

/**
 * Queue state of each of one member's enrollments [docs] (any coach, deleted
 * ones left out by the caller) at [now] on the member's day ([timeZone]):
 * Map(String id -> { lifecycle, transitionedAt }), where lifecycle is
 * enrollmentLifecycle's word, or 'queued' for an unstarted plan held back by
 * another live plan, and transitionedAt is set only on an unstarted, not
 * queued plan that was queued before (the latest instant one of the plans
 * holding it back expired).
 */
export const memberPlanStates = (docs, now = new Date(), timeZone) => {
  // The member's day once, each plan's lifecycle once (enrollmentLifecycle
  // in [timeZone]) - roster reads call this for every member.
  const today = userToday(now, timeZone);
  const lifecycles = new Map(docs.map((d) => [d, enrollmentLifecycleOnDay(d, today)]));
  const live = docs.filter((d) => ['active', 'scheduled'].includes(lifecycles.get(d)));
  const started = docs.filter((d) => d.hasStarted && !d.isDeleted);
  const states = new Map();
  for (const doc of docs) {
    const id = String(doc._id);
    if (isUnstarted(doc, now)) {
      if (live.some((l) => String(l._id) !== id)) {
        states.set(id, { lifecycle: 'queued', transitionedAt: null });
        continue;
      }
      // Was it ever held back? By a plan live after it was bought, now over.
      const boughtAt = time(doc.enrollDate ?? doc.createdAt);
      let transitionedAt = null;
      for (const s of started) {
        if (String(s._id) === id) continue;
        const expiry = planExpiryOf(s, timeZone);
        if (!expiry || expiry.getTime() > now.getTime()) continue;
        const liveFrom = time(s.startedAt); // no startedAt: started before anything we know of
        if (Math.max(boughtAt, liveFrom) < expiry.getTime() && (!transitionedAt || expiry > transitionedAt)) {
          transitionedAt = expiry;
        }
      }
      states.set(id, { lifecycle: 'not_started', transitionedAt });
      continue;
    }
    states.set(id, { lifecycle: lifecycles.get(doc), transitionedAt: null });
  }
  return states;
};

/**
 * Every member's queue states for one coach's roster: the coach's own
 * enrollments, plus the members' started plans with other coaches (a plan
 * running with another coach queues this coach's plan too - Start would be
 * refused), each member judged on their own day.
 *
 * [unstartedOnly]: only the coach's unstarted plans (isUnstarted) come back
 * in coachDocs - all the Pending / Queued lists and their counts read - with
 * the same states: an unstarted plan's state depends only on the member's
 * started plans (any coach), which are loaded either way.
 */
export const loadCoachPlanStates = async (coachId, now = new Date(), { unstartedOnly = false } = {}) => {
  const loadedDocs = await EnrolledClient.find(
    unstartedOnly
      ? {
        coachId,
        isDeleted: { $ne: true },
        hasStarted: { $ne: true },
        $or: [{ endDate: null }, { endDate: { $gte: notEndedCutoff(now) } }],
      }
      : { coachId, isDeleted: { $ne: true } },
    QUEUE_FIELDS,
  ).lean();
  const memberIds = [...new Set(loadedDocs.map((d) => String(d.userId)))];
  const [others, zones] = await Promise.all([
    memberIds.length
      ? EnrolledClient.find(
        // Unstarted-only: this coach's started plans were not loaded above.
        { userId: { $in: memberIds }, ...(unstartedOnly ? {} : { coachId: { $ne: coachId } }), hasStarted: true, isDeleted: { $ne: true } },
        QUEUE_FIELDS,
      ).lean()
      : [],
    timezonesOfUsers(memberIds, now),
  ]);

  // A member whose account was deleted has no User (zones has no entry): their
  // enrollments stay as transaction records but leave the coach's roster.
  const coachDocs = loadedDocs.filter((d) => zones.has(String(d.userId)));
  const byMember = new Map();
  for (const doc of [...coachDocs, ...others]) {
    const key = String(doc.userId);
    if (!byMember.has(key)) byMember.set(key, []);
    byMember.get(key).push(doc);
  }
  const states = new Map();
  for (const [userId, docs] of byMember) {
    for (const [id, state] of memberPlanStates(docs, now, zones.get(userId))) states.set(id, state);
  }
  return { coachDocs, states, zones };
};

/** One member's queue states over all their (non-deleted) enrollments. */
export const loadMemberPlanStates = async (userId, now, timeZone) => {
  const docs = await EnrolledClient.find({ userId, isDeleted: { $ne: true } }, QUEUE_FIELDS).lean();
  return memberPlanStates(docs, now, timeZone);
};

export default { isUnstarted, planExpiryOf, memberPlanStates, loadCoachPlanStates, loadMemberPlanStates };
