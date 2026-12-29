import mongoose from 'mongoose';

import {
  DELETION_ACCOUNT_TYPES,
  DELETION_EVENT_STATUSES,
  DELETION_OP_STATUS,
  DELETION_REASONS,
} from '../constants/account-deletion.js';

/**
 * Account deletion keeps three records, each with a different audience:
 *
 *  AccountDeletionOperation  RESTRICTED, operational. The only record that
 *        links a deletion to an account, and only while it runs: userId is
 *        unset the moment the deletion completes. Holds the step checkpoints
 *        that make a retry resume where a crash stopped. Never read by any
 *        admin or analytics endpoint.
 *
 *  AccountDeletionEvent      ANONYMOUS analytics. Reason, status and times
 *        only - no user id, name, phone or email, and nothing that maps back
 *        to one. What the Admin Portal's Account Deletions page reads.
 *
 *  RetainedTransactionParty  RESTRICTED, finance. The name / phone / email of
 *        a deleted account that appears on transaction records (enrollments,
 *        coach of a sale, ambassador referrals), so those records still show
 *        their customer. Only admin order / finance views read it. Purged 8
 *        years after the deletion (TTL on purgeAfter).
 */

const ACTIVE_STATUSES = [DELETION_OP_STATUS.PROCESSING, DELETION_OP_STATUS.FAILED_RETRYABLE];

const operationSchema = new mongoose.Schema(
  {
    /** The account being deleted; unset on completion. */
    userId: { type: mongoose.Schema.Types.ObjectId, default: undefined },
    status: { type: String, enum: Object.values(DELETION_OP_STATUS), required: true },
    /** The anonymous event this operation reports into. */
    eventId: { type: mongoose.Schema.Types.ObjectId, required: true },
    /**
     * Unguessable handle the app polls while a deletion is still running
     * (the account's own token no longer works by then). Says nothing but the
     * status of this one operation.
     */
    statusToken: { type: String, required: true },
    /** Step name -> when it finished. A retry skips the finished ones. */
    steps: { type: Map, of: Date, default: () => new Map() },
    attempts: { type: Number, default: 0 },
    /** Error code of the last failure - never a message with personal data. */
    lastError: { type: String, default: null },
    lastErrorAt: { type: Date, default: null },
    /** Worker lease: whoever holds it runs the steps; it lapses on a crash. */
    lockedUntil: { type: Date, default: null },
    nextAttemptAt: { type: Date, default: null },
    requestedAt: { type: Date, required: true },
    completedAt: { type: Date, default: null },
    /** Event bookkeeping finished (the last step); retried on its own. */
    eventRecordedAt: { type: Date, default: null },
    /** TTL: removes a completed operation record after its short retention. */
    expiresAt: { type: Date, default: null },
  },
  { versionKey: false, collection: 'account_deletion_operations' },
);
// At most one unfinished deletion per account: a double tap or a second
// device lands on the same operation.
operationSchema.index(
  { userId: 1 },
  { unique: true, name: 'uniq_active_deletion_per_user', partialFilterExpression: { status: { $in: ACTIVE_STATUSES } } },
);
operationSchema.index({ statusToken: 1 }, { unique: true, name: 'uniq_deletion_status_token' });
operationSchema.index({ status: 1, nextAttemptAt: 1 }, { name: 'deletion_retry_queue' });
operationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'deletion_operation_ttl' });

const eventSchema = new mongoose.Schema(
  {
    reason: { type: String, enum: DELETION_REASONS, required: true },
    status: { type: String, enum: DELETION_EVENT_STATUSES, required: true },
    accountType: { type: String, enum: DELETION_ACCOUNT_TYPES, required: true },
    /**
     * Optional member feedback, with phone numbers, emails and links masked.
     * Never shown in lists or exports; cleared after 90 days (feedbackExpiresAt).
     */
    feedback: { type: String, default: null },
    feedbackExpiresAt: { type: Date, default: null },
    requestedAt: { type: Date, required: true },
    deletedAt: { type: Date, default: null },
    deletionDurationMs: { type: Number, default: null },
    schemaVersion: { type: Number, default: 1 },
    /** TTL: anonymous events are kept 3 years. */
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false, collection: 'account_deletion_events' },
);
eventSchema.index({ deletedAt: -1, _id: -1 }, { name: 'deletion_event_deleted' });
eventSchema.index({ requestedAt: -1, _id: -1 }, { name: 'deletion_event_requested' });
eventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'deletion_event_ttl' });
eventSchema.index({ feedbackExpiresAt: 1 }, { name: 'deletion_event_feedback_expiry', sparse: true });

const retainedPartySchema = new mongoose.Schema(
  {
    /** The deleted account's former id: what transaction records still point at. */
    formerUserId: { type: mongoose.Schema.Types.ObjectId, required: true },
    name: { type: String, default: null },
    phone: {
      normalized: { type: String, default: null },
      formatted: { type: String, default: null },
    },
    email: { type: String, default: null },
    /** Why it is kept: which kinds of transaction records reference it. */
    retainedFor: { type: [String], default: [] },
    deletedAt: { type: Date, required: true },
    /** TTL: removed 8 years after the deletion. */
    purgeAfter: { type: Date, required: true },
  },
  { versionKey: false, collection: 'retained_transaction_parties' },
);
retainedPartySchema.index({ formerUserId: 1 }, { unique: true, name: 'uniq_retained_party_user' });
retainedPartySchema.index({ purgeAfter: 1 }, { expireAfterSeconds: 0, name: 'retained_party_ttl' });

export const AccountDeletionOperation = mongoose.model('AccountDeletionOperation', operationSchema);
export const AccountDeletionEvent = mongoose.model('AccountDeletionEvent', eventSchema);
export const RetainedTransactionParty = mongoose.model('RetainedTransactionParty', retainedPartySchema);
