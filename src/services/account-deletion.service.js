import crypto from 'node:crypto';

import mongoose from 'mongoose';

import {
  DELETION_EVENT_STATUS,
  DELETION_LEASE_MS,
  DELETION_MAX_ATTEMPTS,
  DELETION_OP_STATUS,
  DELETION_RETENTION,
} from '../constants/account-deletion.js';
import { ROLE_ADMIN, ROLE_COACH, hasRole } from '../constants/roles.js';
import { AccountDeletionEvent, AccountDeletionOperation, RetainedTransactionParty } from '../models/account-deletion.model.js';
import { AnnouncementEvent, AnnouncementUserState } from '../models/announcement.model.js';
import AuthSession from '../models/auth-session.model.js';
import BodyMetrics from '../models/body-metrics.model.js';
import { BrandAmbassadorActivity, BrandAmbassadorCoupon } from '../models/brand-ambassador.model.js';
import CallRequest from '../models/call-request.model.js';
import CartItem from '../models/cart-item.model.js';
import Coach from '../models/coach.model.js';
import DailyUpdate from '../models/daily-update.model.js';
import DietPlan from '../models/diet-plan.model.js';
import EnrolledClient, { enrollmentLifecycle } from '../models/enrolled-client.model.js';
import FoodLog from '../models/food-log.model.js';
import GoGetFitCoins from '../models/gogetfit-coins.model.js';
import Otp from '../models/otp.model.js';
import OtpLimit from '../models/otp-limit.model.js';
import PostLike from '../models/post-like.model.js';
import PostSave from '../models/post-save.model.js';
import Post from '../models/post.model.js';
import Questionnaire from '../models/questionnaire.model.js';
import ShareEvent from '../models/share-event.model.js';
import Streak from '../models/streak.model.js';
import { TalkEngagement, TalkEvent, TalkVideo } from '../models/talks.models.js';
import UserActivityDay from '../models/user-activity-day.model.js';
import User from '../models/user.model.js';
import WeeklyUpdate from '../models/weekly-update.model.js';
import WorkoutPlan from '../models/workout-plan.model.js';
import { log } from '../logging/index.js';
import { AppError, ERROR_CODES, conflict } from '../utils/errors.js';
import { ensureMemberLock, lockMemberPlans } from './plan-lifecycle.service.js';
import { isUnstarted, loadCoachPlanStates } from './plan-queue.service.js';
import { getStorage } from './storage/index.js';
import { timezoneOfUserId } from './user-timezone.service.js';

/**
 * Self-service account deletion (POST /api/account/delete).
 *
 * The request is checked, an operation is opened, and the steps below run in
 * order. Each step is idempotent and checkpointed on the operation, so a
 * crash, a lost response or a failed step resumes where it stopped - from the
 * request itself, a duplicate request, or the background sweep (every
 * minute). The account is locked first ('deleting': its tokens stop working
 * at once) and the User document is removed last, so nothing is reported
 * deleted while personal data is still in the active database.
 *
 * Transaction records - enrollments (purchases, payments, coupons, coach of
 * the sale), ambassador referrals and payouts, purchased cart lines - are
 * never deleted or anonymised. The member's live plans are stopped
 * (stoppedAt), and the name / phone / email those records need is copied to
 * a restricted RetainedTransactionParty (purged after 8 years).
 *
 * Analytics rows that only count activity (daily activity, share taps, talk
 * events, announcement events) are re-keyed to a random id generated for
 * this deletion and never stored: totals stay right, nothing maps back.
 */

/** The steps, in order. Every one is safe to run twice. */
export const DELETION_STEPS = [
  'lockAccount',
  'revokeSessions',
  'retainTransactionParty',
  'stopPlans',
  'retireCoachProfile',
  'retireAmbassador',
  'deleteMedia',
  'deleteContent',
  'anonymiseAnalytics',
  'deleteUser',
];

const LIVE_LIFECYCLES = new Set(['active', 'scheduled', 'queued']);

const plusMs = (date, ms) => new Date(date.getTime() + ms);
const codeOf = (error) => (error instanceof AppError ? error.code : error?.code ? `DB_${error.code}` : error?.name || 'ERROR');

// ─── eligibility ─────────────────────────────────────────────────────────────

/**
 * A coach's enrollments that are still live for the client: running,
 * started-and-dated-ahead, queued, or bought and not started (Pending).
 */
const coachLiveClientCount = async (coach, now) => {
  const { coachDocs, states } = await loadCoachPlanStates(coach._id, now);
  const live = new Set();
  for (const doc of coachDocs) {
    if (doc.stoppedAt) continue;
    const lifecycle = states.get(String(doc._id))?.lifecycle;
    if (LIVE_LIFECYCLES.has(lifecycle) || (lifecycle === 'not_started' && isUnstarted(doc, now))) live.add(String(doc.userId));
  }
  return live.size;
};

export const COACH_HAS_CLIENTS_MESSAGE =
  'You currently have active or upcoming clients associated with your account. You cannot delete your account at this time. Please contact GOGETFIT Admin for assistance.';

/**
 * Whether [user] may delete their account now. Refusals:
 *  409 COACH_HAS_ACTIVE_CLIENTS - a coach with any live client (decided by the owner).
 *  409 LAST_ADMIN_ACCOUNT       - the only active admin (the portal would be locked out).
 */
export const deletionEligibility = async (user, now = new Date()) => {
  if (hasRole(user, ROLE_COACH)) {
    const coach = await Coach.findOne({ userId: user._id }, { _id: 1 }).lean();
    if (coach && (await coachLiveClientCount(coach, now)) > 0) {
      return { allowed: false, code: ERROR_CODES.COACH_HAS_ACTIVE_CLIENTS, message: COACH_HAS_CLIENTS_MESSAGE };
    }
  }
  if (hasRole(user, ROLE_ADMIN)) {
    const others = await User.countDocuments({ _id: { $ne: user._id }, roles: ROLE_ADMIN, status: 'active' });
    if (others === 0) {
      return {
        allowed: false,
        code: ERROR_CODES.LAST_ADMIN_ACCOUNT,
        message: 'This is the only admin account. Add another admin before deleting it.',
      };
    }
  }
  return { allowed: true, code: null, message: null };
};

const accountTypeOf = (user) => (hasRole(user, ROLE_ADMIN) ? 'admin' : hasRole(user, ROLE_COACH) ? 'coach' : 'member');

/**
 * Masks what would identify someone in free-text feedback: emails, links and
 * phone-like digit runs. The rest is kept for product feedback, then cleared
 * after 90 days.
 */
export const redactFeedback = (text) => {
  if (typeof text !== 'string') return null;
  const cleaned = text
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]')
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '[link]')
    .replace(/\+?\d[\d\s().-]{6,}\d/g, '[number]')
    .trim();
  return cleaned === '' ? null : cleaned;
};

// ─── steps ───────────────────────────────────────────────────────────────────

const storage = () => getStorage();

const removeFolders = async (folders) => {
  const driver = storage();
  for (const folder of folders) await driver.removeFolder(folder);
};

/** The step implementations. Exported as a test seam (failure injection) only. */
export const STEP_IMPL = {
  /** The account can no longer sign in or use any token from here on. */
  lockAccount: async ({ userId }) => {
    await User.updateOne({ _id: userId }, { $set: { status: 'deleting', activeAppSessionId: null } });
  },

  revokeSessions: async ({ userId }) => {
    await AuthSession.deleteMany({ userId });
  },

  /**
   * Copies the name / phone / email that transaction records show into the
   * restricted retained record - only when such records reference the account
   * (as customer, as the coach of a sale, or as an ambassador).
   */
  retainTransactionParty: async ({ userId, user, now }) => {
    if (!user) return;
    const coach = await Coach.findOne({ userId }, { _id: 1 }).lean();
    const [asCustomer, asCoach, asAmbassador] = await Promise.all([
      EnrolledClient.exists({ userId }),
      coach ? EnrolledClient.exists({ coachId: coach._id }) : null,
      BrandAmbassadorCoupon.exists({ userId }),
    ]);
    const retainedFor = [asCustomer && 'customer', asCoach && 'coach', asAmbassador && 'ambassador'].filter(Boolean);
    if (retainedFor.length === 0) return;
    await RetainedTransactionParty.updateOne(
      { formerUserId: userId },
      {
        $setOnInsert: {
          formerUserId: userId,
          name: user.profile?.name ?? null,
          phone: { normalized: user.phone?.normalized ?? null, formatted: user.phone?.formatted ?? null },
          email: user.profile?.email ?? null,
          retainedFor,
          deletedAt: now,
          purgeAfter: plusMs(now, DELETION_RETENTION.retainedPartyMs),
        },
      },
      { upsert: true },
    );
  },

  /**
   * Ends the member's live plans as a coach Stop would: stoppedAt / stoppedBy
   * only - dates, purchase and payment stay as they are. Running, dated-ahead,
   * queued and bought-not-started plans; completed ones are left completed.
   */
  stopPlans: async ({ userId, now }) => {
    const timeZone = await timezoneOfUserId(userId, now);
    await ensureMemberLock(userId);
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await lockMemberPlans(userId, session);
        const docs = await EnrolledClient.find({ userId, stoppedAt: null, isDeleted: { $ne: true } }).session(session).lean();
        const live = docs.filter((d) => {
          const lifecycle = enrollmentLifecycle(d, now, timeZone);
          return lifecycle === 'active' || lifecycle === 'scheduled' || (lifecycle === 'not_started' && isUnstarted(d, now));
        });
        if (live.length === 0) return;
        await EnrolledClient.updateMany(
          { _id: { $in: live.map((d) => d._id) }, stoppedAt: null },
          { $set: { stoppedAt: now, stoppedBy: userId, updatedBy: userId } },
          { session },
        );
      });
    } finally {
      await session.endSession();
    }
  },

  /**
   * A coach's profile is hidden and emptied (photos, bio, links,
   * certificates). The Coach document itself stays: enrollments name it as
   * the coach of past sales.
   */
  retireCoachProfile: async ({ userId }) => {
    const coach = await Coach.findOne({ userId }, { _id: 1 }).lean();
    if (!coach) return;
    await removeFolders([`coaches/${coach._id}`]);
    await Coach.updateOne(
      { _id: coach._id },
      {
        $set: {
          status: 'inactive',
          'profile.profilePicture': null,
          'profile.coverPicture': null,
          'profile.specialization': null,
          'profile.description': null,
          'profile.languages': [],
          'profile.facebook': null,
          'profile.instagram': null,
          'profile.linkedin': null,
          certifications: [],
        },
      },
    );
  },

  /** An ambassador's coupon stops working; referrals and payouts stay. */
  retireAmbassador: async ({ userId, now }) => {
    const coupon = await BrandAmbassadorCoupon.findOneAndUpdate({ userId, status: 'active' }, { $set: { status: 'inactive' } }, { new: false }).lean();
    if (!coupon) return;
    await BrandAmbassadorActivity.create({
      ambassadorCouponId: coupon._id,
      entityType: 'ambassador',
      entityId: coupon._id,
      action: 'deactivated',
      detail: 'Account deleted by its owner',
      actorId: null,
      actorRole: 'system',
      before: { status: 'active' },
      after: { status: 'inactive' },
      at: now,
    });
  },

  /** Every file the account owns: avatar, check-in photos and videos, meal photos, post media. */
  deleteMedia: async ({ userId, user }) => {
    const id = String(userId);
    const [enrollmentIds, postIds] = await Promise.all([
      EnrolledClient.distinct('_id', { userId }),
      Post.distinct('_id', { authorUserId: userId }),
    ]);
    await removeFolders([
      `weekly-updates/${id}`,
      `food-logs/${id}`,
      ...enrollmentIds.map((e) => `body-metrics/${e}`),
      ...postIds.map((p) => `posts/${p}`),
    ]);
    // Avatars are content-addressed in one shared folder: an identical image
    // uploaded by someone else is the same file, so it stays while used.
    const avatar = user?.profile?.profilePicture;
    if (avatar && !(await User.exists({ _id: { $ne: userId }, 'profile.profilePicture': avatar }))) {
      await storage().remove(avatar);
    }
  },

  /** The account's own records, and its marks on shared content (likes, saves, Hi-Fis). */
  deleteContent: async ({ userId, user }) => {
    // Posts the account wrote, with everyone's likes and saves of them.
    const postIds = await Post.distinct('_id', { authorUserId: userId });
    if (postIds.length) {
      await PostLike.deleteMany({ postId: { $in: postIds } });
      await PostSave.deleteMany({ postId: { $in: postIds } });
      await Post.deleteMany({ _id: { $in: postIds } });
    }
    // Its likes of others' posts: each like is removed, then counted off once.
    for await (const like of PostLike.find({ userId }, { postId: 1 }).lean().cursor()) {
      const { deletedCount } = await PostLike.deleteOne({ _id: like._id });
      if (deletedCount) await Post.updateOne({ _id: like.postId, likeCount: { $gt: 0 } }, { $inc: { likeCount: -1 } });
    }
    await PostSave.deleteMany({ userId });
    // Talks Hi-Fis and saves, counted off the same way.
    for await (const e of TalkEngagement.find({ userId }).lean().cursor()) {
      const { deletedCount } = await TalkEngagement.deleteOne({ _id: e._id });
      if (!deletedCount) continue;
      const dec = {};
      if (e.hifi) dec.hifiCount = -1;
      if (e.saved) dec.saveCount = -1;
      if (Object.keys(dec).length) {
        const guard = Object.fromEntries(Object.keys(dec).map((k) => [k, { $gt: 0 }]));
        await TalkVideo.updateOne({ _id: e.talksVideoId, ...guard }, { $inc: dec });
      }
    }
    await Promise.all([
      DailyUpdate.deleteMany({ clientId: userId }),
      FoodLog.deleteMany({ clientId: userId }),
      WeeklyUpdate.deleteMany({ clientId: userId }),
      BodyMetrics.deleteMany({ userId }),
      Questionnaire.deleteMany({ userId }),
      DietPlan.deleteMany({ clientId: userId }),
      WorkoutPlan.deleteMany({ clientId: userId }),
      Streak.deleteMany({ clientId: userId }),
      GoGetFitCoins.deleteMany({ clientId: userId }),
      AnnouncementUserState.deleteMany({ userId }),
      CallRequest.deleteMany({ userId }),
      // Purchased cart lines are part of the order record; the open cart is not.
      CartItem.deleteMany({ userId, status: { $ne: 'purchased' } }),
    ]);
    const phone = user?.phone?.normalized;
    if (phone) {
      await Promise.all([Otp.deleteMany({ phoneNormalized: phone }), OtpLimit.deleteOne({ _id: `phone:${phone}` })]);
    }
  },

  /** Counting-only analytics move to a random id made for this deletion and never stored. */
  anonymiseAnalytics: async ({ userId }) => {
    const pseudonym = new mongoose.Types.ObjectId();
    await Promise.all([
      UserActivityDay.updateMany({ userId }, { $set: { userId: pseudonym } }),
      ShareEvent.updateMany({ userId }, { $set: { userId: pseudonym } }),
      TalkEvent.updateMany({ userId }, { $set: { userId: pseudonym } }),
      AnnouncementEvent.updateMany({ userId }, { $set: { userId: pseudonym } }),
    ]);
  },

  deleteUser: async ({ userId }) => {
    await User.deleteOne({ _id: userId });
  },
};

// ─── running an operation ────────────────────────────────────────────────────

/** Takes the operation's lease, or null when another worker holds it or it is finished. */
const claim = (opId, now) =>
  AccountDeletionOperation.findOneAndUpdate(
    {
      _id: opId,
      status: { $in: [DELETION_OP_STATUS.PROCESSING, DELETION_OP_STATUS.FAILED_RETRYABLE] },
      $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }],
    },
    { $set: { lockedUntil: plusMs(now, DELETION_LEASE_MS), status: DELETION_OP_STATUS.PROCESSING }, $inc: { attempts: 1 } },
    { new: true },
  ).lean();

const backoffMs = (attempts) => Math.min(60 * 60 * 1000, 30 * 1000 * 2 ** Math.max(0, attempts - 1));

/**
 * The deletion is finished: the anonymous event says so, and the operation
 * forgets the account. Retried on its own if the event write fails.
 */
const complete = async (op, now) => {
  await AccountDeletionEvent.updateOne(
    { _id: op.eventId },
    { $set: { status: DELETION_EVENT_STATUS.DELETED, deletedAt: now, deletionDurationMs: Math.max(0, now - new Date(op.requestedAt)) } },
  );
  await AccountDeletionOperation.updateOne(
    { _id: op._id },
    {
      $set: {
        status: DELETION_OP_STATUS.COMPLETED,
        completedAt: now,
        eventRecordedAt: now,
        lockedUntil: null,
        nextAttemptAt: null,
        expiresAt: plusMs(now, DELETION_RETENTION.completedOperationMs),
      },
      $unset: { userId: 1 },
    },
  );
  log('info', 'ACCOUNT_DELETION_COMPLETED', { deletion: { operationId: String(op._id), attempts: op.attempts } });
};

/**
 * Runs the unfinished steps of [opId] under its lease. Returns the
 * operation's status afterwards: 'completed', 'failed_retryable',
 * 'failed_final', or 'busy' when another worker holds the lease.
 */
export const runDeletionOperation = async (opId, { now = () => new Date() } = {}) => {
  const op = await claim(opId, now());
  if (!op) {
    const current = await AccountDeletionOperation.findById(opId, { status: 1 }).lean();
    return current?.status === DELETION_OP_STATUS.COMPLETED ? DELETION_OP_STATUS.COMPLETED : current ? 'busy' : null;
  }
  const done = op.steps instanceof Map ? op.steps : new Map(Object.entries(op.steps ?? {}));
  let step = null;
  try {
    if (op.userId) {
      const user = await User.findById(op.userId).lean();
      for (step of DELETION_STEPS) {
        if (done.has(step)) continue;
        await STEP_IMPL[step]({ userId: op.userId, user, now: now() });
        await AccountDeletionOperation.updateOne({ _id: op._id }, { $set: { [`steps.${step}`]: now() } });
      }
    }
    step = 'complete';
    await complete(op, now());
    return DELETION_OP_STATUS.COMPLETED;
  } catch (error) {
    const final = op.attempts >= DELETION_MAX_ATTEMPTS;
    const at = now();
    await AccountDeletionOperation.updateOne(
      { _id: op._id },
      {
        $set: {
          status: final ? DELETION_OP_STATUS.FAILED_FINAL : DELETION_OP_STATUS.FAILED_RETRYABLE,
          lastError: `${step}:${codeOf(error)}`.slice(0, 120),
          lastErrorAt: at,
          lockedUntil: null,
          nextAttemptAt: final ? null : plusMs(at, backoffMs(op.attempts)),
        },
      },
    );
    if (final) await AccountDeletionEvent.updateOne({ _id: op.eventId }, { $set: { status: DELETION_EVENT_STATUS.FAILED } });
    // Operation id and step only: never the account, its phone or the message.
    log(final ? 'error' : 'warn', 'ACCOUNT_DELETION_STEP_FAILED', {
      deletion: { operationId: String(op._id), step, attempts: op.attempts, final },
      error: { name: error?.name, code: codeOf(error) },
    });
    return final ? DELETION_OP_STATUS.FAILED_FINAL : DELETION_OP_STATUS.FAILED_RETRYABLE;
  }
};

// ─── the request ─────────────────────────────────────────────────────────────

const pendingError = (statusToken) =>
  new AppError(
    503,
    ERROR_CODES.ACCOUNT_DELETION_PENDING,
    "We couldn't finish deleting your account yet. We'll keep trying automatically.",
    { statusToken },
  );

/** The unfinished operation for [userId], creating it (and its event) when none exists. */
const openOperation = async (user, { reason, feedback }, now) => {
  const existing = await AccountDeletionOperation.findOne({
    userId: user._id,
    status: { $in: [DELETION_OP_STATUS.PROCESSING, DELETION_OP_STATUS.FAILED_RETRYABLE] },
  }).lean();
  if (existing) return existing;

  const redacted = redactFeedback(feedback);
  const event = await AccountDeletionEvent.create({
    reason,
    status: DELETION_EVENT_STATUS.PENDING,
    accountType: accountTypeOf(user),
    feedback: redacted,
    feedbackExpiresAt: redacted ? plusMs(now, DELETION_RETENTION.feedbackMs) : null,
    requestedAt: now,
    expiresAt: plusMs(now, DELETION_RETENTION.eventMs),
  });
  try {
    const op = await AccountDeletionOperation.create({
      userId: user._id,
      status: DELETION_OP_STATUS.PROCESSING,
      eventId: event._id,
      statusToken: crypto.randomBytes(24).toString('base64url'),
      requestedAt: now,
    });
    log('info', 'ACCOUNT_DELETION_REQUESTED', { deletion: { operationId: String(op._id), reason } });
    return op.toObject();
  } catch (error) {
    // A concurrent request opened it first: use that one, drop this event.
    await AccountDeletionEvent.deleteOne({ _id: event._id });
    if (error?.code !== 11000) throw error;
    return AccountDeletionOperation.findOne({ userId: user._id, status: { $in: [DELETION_OP_STATUS.PROCESSING, DELETION_OP_STATUS.FAILED_RETRYABLE] } }).lean();
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Deletes [user]'s account. Resolves { status: 'completed' } once the
 * account and its personal data are gone. Throws 409 when the account may
 * not be deleted, and 503 ACCOUNT_DELETION_PENDING (with a statusToken the
 * app polls) when a step failed and the server will retry it.
 */
export const requestAccountDeletion = async (user, input, { now = () => new Date(), waitMs = 25_000 } = {}) => {
  const eligibility = await deletionEligibility(user, now());
  if (!eligibility.allowed) throw conflict(eligibility.code, eligibility.message);

  const op = await openOperation(user, input, now());
  let status = await runDeletionOperation(op._id, { now });
  // Another request (a double tap, a second device) holds the lease: wait for it.
  const deadline = Date.now() + waitMs;
  while (status === 'busy' && Date.now() < deadline) {
    await sleep(300);
    const current = await AccountDeletionOperation.findById(op._id, { status: 1, lockedUntil: 1 }).lean();
    if (!current || current.status === DELETION_OP_STATUS.COMPLETED) status = DELETION_OP_STATUS.COMPLETED;
    else if (current.status !== DELETION_OP_STATUS.PROCESSING) status = current.status;
  }
  if (status === DELETION_OP_STATUS.COMPLETED) return { status: 'completed' };
  throw pendingError(op.statusToken);
};

/** GET /api/account/deletion-status/:token - 'processing' | 'completed' | 'failed', or null. */
export const deletionStatusOf = async (token) => {
  if (typeof token !== 'string' || token.length < 16 || token.length > 64) return null;
  const op = await AccountDeletionOperation.findOne({ statusToken: token }, { status: 1 }).lean();
  if (!op) return null;
  if (op.status === DELETION_OP_STATUS.COMPLETED) return 'completed';
  if (op.status === DELETION_OP_STATUS.FAILED_FINAL) return 'failed';
  return 'processing';
};

// ─── background sweep ────────────────────────────────────────────────────────

/**
 * Retries unfinished operations whose backoff has passed (or whose worker
 * died holding the lease), and clears deletion feedback past its 90 days.
 */
export const sweepAccountDeletions = async (now = new Date(), { limit = 10 } = {}) => {
  const due = await AccountDeletionOperation.find(
    {
      status: { $in: [DELETION_OP_STATUS.PROCESSING, DELETION_OP_STATUS.FAILED_RETRYABLE] },
      $and: [
        { $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] },
        { $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }] },
      ],
    },
    { _id: 1 },
  )
    .sort({ requestedAt: 1 })
    .limit(limit)
    .lean();
  const results = [];
  for (const { _id } of due) results.push(await runDeletionOperation(_id));
  const { modifiedCount: feedbackCleared } = await AccountDeletionEvent.updateMany(
    { feedbackExpiresAt: { $ne: null, $lte: now } },
    { $set: { feedback: null, feedbackExpiresAt: null } },
  );
  return { retried: results.length, completed: results.filter((s) => s === DELETION_OP_STATUS.COMPLETED).length, feedbackCleared };
};

// The timer that calls sweepAccountDeletions lives in account-deletion-sweep.js.

export default { requestAccountDeletion, deletionEligibility, deletionStatusOf, runDeletionOperation, sweepAccountDeletions };
