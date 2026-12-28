import mongoose from 'mongoose';

import { ROLE_CLIENT, mergeRoles } from '../constants/roles.js';
import { traced } from '../logging/index.js';
import Coach from '../models/coach.model.js';
import EnrolledClient from '../models/enrolled-client.model.js';
import User from '../models/user.model.js';
import { now as clockNow } from '../utils/clock.js';
import { ERROR_CODES, badRequest, conflict, notFound } from '../utils/errors.js';
import { tryNormalizePhone } from '../utils/phone.js';
import { storageDayOf } from '../utils/user-timezone.js';
import { PAGE_SIZE } from '../utils/pagination.js';
import { LOOKUP_STAGES, escapeRegex } from './enrolled-client.service.js';

/**
 * Group plans: an admin adds the other members to a purchase that already paid
 * for them. The purchaser gives GoGetFit their numbers in person; nothing here
 * collects, invites or creates accounts.
 *
 *   - The group's size is the purchase's own `capacitySeats`, never the plan's
 *     current personsAllowed. A purchase without that field cannot be used.
 *   - A member is an enrollment of their own linked by `groupPurchaseId`, with
 *     no payment and 0 seats: coach slots, the enrollment count, revenue and
 *     purchases were all counted when the plan was bought and never move here.
 *   - It is not started: as for every client, the coach starts it once that
 *     member's own diet and workout plans are assigned.
 *   - Who is assigned is always read from those rows; no counter can drift.
 */

const SUCCESS_PAYMENT = 'Success';
// Search pickers, not paged lists: one page of PAGE_SIZE, then `hasMore` asks
// the admin to narrow the search.
const SEARCH_LIMIT = PAGE_SIZE;
const CANDIDATE_LIMIT = PAGE_SIZE;

const notFoundPurchase = () => notFound(ERROR_CODES.GROUP_PURCHASE_NOT_FOUND, 'Group plan purchase not found');

/** Live group purchases: only a purchaser's row holds more than one seat. */
const GROUP_PURCHASE = { capacitySeats: { $gt: 1 }, isDeleted: { $ne: true } };

/** The digits of a term that is a phone number (or part of one), else null. */
const phoneDigits = (term) => {
  if (!/^[+\d\s().-]+$/.test(term)) return null;
  return term.replace(/\D/g, '').replace(/^0+/, '') || null;
};

/** A complete phone number, normalized exactly as login stores it, else null. */
const completePhone = (term) => {
  if (phoneDigits(term) === null) return null;
  const parsed = tryNormalizePhone(term);
  return parsed.ok ? parsed.normalized : null;
};

/** The ways a typed phone can match `phone.normalized` at [path]. */
const phoneMatches = (term, path) => {
  const digits = phoneDigits(term);
  const complete = completePhone(term);
  return [...(digits ? [{ [path]: new RegExp(digits) }] : []), ...(complete ? [{ [path]: complete }] : [])];
};

const toPerson = (user) => ({
  id: String(user._id),
  name: user.profile?.name ?? null,
  phone: user.phone?.normalized ?? null,
  profilePicture: user.profile?.profilePicture ?? null,
});

const iso = (date) => (date ? new Date(date).toISOString() : null);

const MEMBERS_STAGE = {
  $lookup: {
    from: 'enrolledclients',
    localField: '_id',
    foreignField: 'groupPurchaseId',
    as: 'members',
    pipeline: [
      { $match: { isDeleted: { $ne: true } } },
      { $sort: { createdAt: 1, _id: 1 } },
      { $lookup: { from: 'users', localField: 'userId', foreignField: '_id', as: 'user', pipeline: [{ $project: { 'profile.name': 1, 'profile.profilePicture': 1, 'phone.normalized': 1 } }] } },
      { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
      { $project: { userId: 1, user: 1 } },
    ],
  },
};

const toGroupPurchase = (doc) => {
  const totalMembers = doc.capacitySeats;
  const assignedMembers = 1 + doc.members.length; // The purchaser is Member 1.
  const remaining = Math.max(0, totalMembers - assignedMembers);
  return {
    id: String(doc._id),
    owner: toPerson(doc.user ?? { _id: doc.userId }),
    coach: doc.coach ? { id: String(doc.coach._id), name: doc.coach.user?.profile?.name ?? null, level: doc.coach.profile?.level ?? null } : null,
    plan: doc.plan ? { id: String(doc.plan._id), name: doc.plan.name ?? null, durationWeeks: doc.plan.durationWeeks ?? null } : null,
    paymentReference: doc.payment?.transactionId ?? doc.payment?.referenceId ?? null,
    paymentStatus: doc.payment?.status ?? null,
    enrollDate: iso(doc.enrollDate),
    startDate: iso(doc.startDate),
    endDate: iso(doc.endDate),
    /** The plan days as yyyy-mm-dd (decoded from the IST-midnight storage). Prefer these to the instants. */
    startDay: storageDayOf(doc.startDate),
    endDay: storageDayOf(doc.endDate),
    totalMembers,
    assignedMembers,
    remaining,
    assignmentStatus: remaining === 0 ? 'fully_assigned' : doc.members.length > 0 ? 'partially_assigned' : 'not_assigned',
    /** Everyone added so far, in order; the purchaser is Member 1. */
    members: doc.members.map((m, i) => ({ ...toPerson(m.user ?? { _id: m.userId }), enrollmentId: String(m._id), memberNumber: i + 2 })),
  };
};

/**
 * GET /api/admin/group-purchases?search= - paid group purchases whose owner,
 * payment reference or id matches, newest first. Fully assigned ones are
 * included, so the admin sees why one cannot be chosen. `hasMore`: the list was
 * cut, so the admin should narrow the search.
 */
export const searchGroupPurchases = async (search) => {
  const rx = new RegExp(escapeRegex(search), 'i');
  const id = /^[a-f\d]{24}$/i.test(search) ? new mongoose.Types.ObjectId(search) : null;
  const docs = await EnrolledClient.aggregate([
    { $match: { ...GROUP_PURCHASE, stoppedAt: null, 'payment.status': SUCCESS_PAYMENT } },
    // Only the owner join is needed to search; the rest joins the cut page.
    LOOKUP_STAGES[0],
    { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
    {
      $match: {
        $or: [
          { 'user.profile.name': rx },
          ...phoneMatches(search, 'user.phone.normalized'),
          { 'payment.transactionId': rx },
          { 'payment.referenceId': rx },
          ...(id ? [{ userId: id }, { _id: id }] : []),
        ],
      },
    },
    { $sort: { enrollDate: -1, _id: -1 } },
    { $limit: SEARCH_LIMIT + 1 },
    ...LOOKUP_STAGES,
    MEMBERS_STAGE,
  ]);
  return { groupPurchases: docs.slice(0, SEARCH_LIMIT).map(toGroupPurchase), hasMore: docs.length > SEARCH_LIMIT };
};

/** GET /api/admin/group-purchases/:id. */
export const getGroupPurchaseById = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw notFoundPurchase();
  const [doc] = await EnrolledClient.aggregate([
    { $match: { _id: new mongoose.Types.ObjectId(String(id)), ...GROUP_PURCHASE } },
    ...LOOKUP_STAGES,
    MEMBERS_STAGE,
  ]);
  if (!doc) throw notFoundPurchase();
  return toGroupPurchase(doc);
};

/**
 * Why [user] cannot join the group, or null when they can. The one rule for the
 * search (which only shows it) and the assignment (which enforces it).
 */
const ineligibility = (user, { ownerId, coachUserId, assignedIds }) => {
  const id = String(user._id);
  if (id === ownerId) return { code: 'plan_owner', message: 'Plan owner - already Member 1' };
  if (assignedIds.has(id)) return { code: 'already_assigned', message: 'Already Assigned' };
  if (user.status !== 'active') return { code: 'inactive', message: `Account is ${user.status ?? 'not active'}` };
  if (id === coachUserId) return { code: 'plan_coach', message: 'This is the coach of this plan' };
  return null;
};

const groupContext = async (purchase, session = null) => {
  const members = await EnrolledClient.find({ groupPurchaseId: purchase._id, isDeleted: { $ne: true } }, { userId: 1, groupRequestId: 1 }).session(session).lean();
  const coach = await Coach.findById(purchase.coachId, { userId: 1, status: 1 }).session(session).lean();
  return {
    members,
    coach,
    ownerId: String(purchase.userId),
    coachUserId: coach ? String(coach.userId) : null,
    assignedIds: new Set(members.map((m) => String(m.userId))),
  };
};

/**
 * GET /api/admin/group-purchases/:id/candidates?search= - registered users by
 * name or phone, each with whether they can join. `unregisteredPhone` is the
 * number when a complete one was typed and nobody has it.
 */
export const searchGroupCandidates = async (purchaseId, search) => {
  const purchase = mongoose.isValidObjectId(purchaseId)
    ? await EnrolledClient.findOne({ _id: purchaseId, ...GROUP_PURCHASE }, { userId: 1, coachId: 1 }).lean()
    : null;
  if (!purchase) throw notFoundPurchase();

  const [context, users] = await Promise.all([
    groupContext(purchase),
    User.find(
      { $or: [{ 'profile.name': new RegExp(escapeRegex(search), 'i') }, ...phoneMatches(search, 'phone.normalized')] },
      { 'profile.name': 1, 'profile.profilePicture': 1, 'phone.normalized': 1, status: 1 },
    )
      .sort({ 'profile.name': 1, _id: 1 })
      .limit(CANDIDATE_LIMIT + 1)
      .lean(),
  ]);

  return {
    candidates: users.slice(0, CANDIDATE_LIMIT).map((user) => {
      const reason = ineligibility(user, context);
      return { ...toPerson(user), eligible: reason === null, reason: reason?.code ?? null, reasonMessage: reason?.message ?? null };
    }),
    hasMore: users.length > CANDIDATE_LIMIT,
    unregisteredPhone: users.length === 0 ? completePhone(search) : null,
  };
};

/**
 * POST /api/admin/group-purchases/:id/members - enrolls every chosen user under
 * the purchase, or none of them. Everything is re-read and re-checked here.
 *
 * Bumping the purchase first makes two admins' transactions conflict: MongoDB
 * aborts one and withTransaction re-runs it, where it reads the other's members.
 * A repeated [requestId] with the same users is a retry and adds nobody.
 */
const assignGroupMembersImpl = async (purchaseId, { userIds, requestId }, adminId, at = clockNow()) => {
  if (!mongoose.isValidObjectId(purchaseId)) throw notFoundPurchase();
  const session = await mongoose.startSession();
  let replay = false;
  try {
    await session.withTransaction(async () => {
      replay = false;
      const purchase = await EnrolledClient.findOneAndUpdate(
        { _id: purchaseId, ...GROUP_PURCHASE },
        { $inc: { groupAssignmentSeq: 1 } },
        { new: true, session },
      ).lean();
      if (!purchase) throw notFoundPurchase();

      const context = await groupContext(purchase, session);
      const sameRequest = context.members.filter((m) => m.groupRequestId === requestId).map((m) => String(m.userId));
      if (sameRequest.length > 0) {
        if (sameRequest.length !== userIds.length || !userIds.every((id) => sameRequest.includes(id))) {
          throw conflict(ERROR_CODES.GROUP_REQUEST_REUSED, 'This request was already used for other members. Please start again.');
        }
        replay = true;
        return;
      }

      if (purchase.payment?.status !== SUCCESS_PAYMENT) {
        throw badRequest(ERROR_CODES.GROUP_PURCHASE_NOT_ELIGIBLE, "This purchase's payment was not successful");
      }
      if (purchase.stoppedAt) throw badRequest(ERROR_CODES.GROUP_PURCHASE_NOT_ELIGIBLE, 'This plan was stopped by the coach');
      if (context.coach?.status !== 'active') throw badRequest(ERROR_CODES.COACH_INACTIVE, "This plan's coach is inactive");

      const found = await User.find({ _id: { $in: userIds } }, { status: 1, roles: 1, 'profile.name': 1, 'phone.normalized': 1 }).session(session).lean();
      const byId = new Map(found.map((u) => [String(u._id), u]));
      const users = userIds.map((id) => {
        const user = byId.get(id);
        if (!user) throw notFound(ERROR_CODES.USER_NOT_FOUND, 'A selected member is not registered in GoGetFit', { userId: id });
        const reason = ineligibility(user, context);
        if (reason) {
          throw conflict(
            ERROR_CODES.GROUP_MEMBER_NOT_ELIGIBLE,
            `${user.profile?.name ?? user.phone?.normalized ?? 'A selected member'} cannot be assigned: ${reason.message}`,
            { userId: id, reason: reason.code },
          );
        }
        return user;
      });

      const remaining = purchase.capacitySeats - 1 - context.members.length;
      if (users.length > remaining) {
        throw conflict(
          ERROR_CODES.GROUP_SEATS_EXCEEDED,
          remaining <= 0
            ? 'All members of this plan are already assigned'
            : `Only ${remaining} member${remaining === 1 ? '' : 's'} can still be added to this plan`,
          { remaining: Math.max(0, remaining) },
        );
      }

      await EnrolledClient.create(
        users.map((user) => ({
          userId: user._id,
          planId: purchase.planId,
          coachId: purchase.coachId,
          enrollDate: at,
          capacityAccountingMonth: purchase.capacityAccountingMonth,
          capacitySeats: 0,
          groupPurchaseId: purchase._id,
          groupRequestId: requestId,
          hasStarted: false,
          isDeleted: false,
          createdBy: adminId,
          updatedBy: adminId,
        })),
        { session, ordered: true },
      );

      // An enrollment makes the account a client, as every purchase does.
      for (const user of users) {
        if ((user.roles ?? []).includes(ROLE_CLIENT)) continue;
        await User.updateOne({ _id: user._id }, { $set: { roles: mergeRoles(user.roles, [ROLE_CLIENT]) } }, { session });
      }
    });
  } finally {
    await session.endSession();
  }
  return { groupPurchase: await getGroupPurchaseById(purchaseId), assignedNow: userIds.length, idempotentReplay: replay };
};

export const assignGroupMembers = traced('groupEnrollment.assignMembers', assignGroupMembersImpl, {
  event: 'ADMIN_GROUP_MEMBERS_ASSIGN',
  describe: (purchaseId, input, adminId) => ({ groupPurchaseId: String(purchaseId), userIds: input?.userIds, adminId: String(adminId ?? '') }),
  result: (r) => ({ assignedNow: r?.assignedNow, idempotentReplay: r?.idempotentReplay, remaining: r?.groupPurchase?.remaining }),
});
