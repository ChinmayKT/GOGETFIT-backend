/**
 * Self-service account deletion: the reasons a member may pick, the exact
 * phrase they must type, and how long each kind of record is kept.
 *
 * Policy (owner-approved, 2026-12-29):
 *  - Any account may delete itself; a coach with an active or upcoming client
 *    is refused (COACH_HAS_ACTIVE_CLIENTS) and must contact GOGETFIT Admin.
 *  - Transaction records (enrollments, payments, coupons, ambassador
 *    referrals and payouts) are never deleted or anonymised. The member's
 *    live plans are only stopped (stoppedAt), as a coach Stop would.
 *  - The name, phone and email those records need are copied into a
 *    restricted retained-transaction-party record, purged after 8 years.
 *  - The anonymous deletion analytics event never holds the user id, name,
 *    phone or email.
 */

/** What the member must type, exactly, to confirm. */
export const DELETE_CONFIRMATION_PHRASE = 'DELETE ACCOUNT';

/** Reason keys, in the order the app shows them, and their labels. */
export const DELETION_REASON_LABELS = {
  no_longer_need_app: 'No longer need the app',
  not_seeing_results: 'Not seeing expected results',
  technical_issues: 'Facing technical issues',
  too_expensive: 'Too expensive',
  switching_app: 'Switching to another app',
  privacy_concerns: 'Privacy concerns',
  other: 'Other',
};
export const DELETION_REASONS = Object.keys(DELETION_REASON_LABELS);

/** Optional free-text feedback: at most this many characters. */
export const DELETION_FEEDBACK_MAX = 200;

/** Lifecycle of one deletion operation (restricted, operational). */
export const DELETION_OP_STATUS = {
  PROCESSING: 'processing',
  COMPLETED: 'completed',
  FAILED_RETRYABLE: 'failed_retryable',
  FAILED_FINAL: 'failed_final',
};

/** What the admin dashboard shows for an anonymous deletion event. */
export const DELETION_EVENT_STATUS = { PENDING: 'pending', DELETED: 'deleted', FAILED: 'failed' };
export const DELETION_EVENT_STATUSES = Object.values(DELETION_EVENT_STATUS);

/** Account kinds recorded on the anonymous event (never who). */
export const DELETION_ACCOUNT_TYPES = ['member', 'coach', 'admin'];

const DAY_MS = 24 * 60 * 60 * 1000;
export const DELETION_RETENTION = {
  /** Free-text feedback is cleared from the event after this long. */
  feedbackMs: 90 * DAY_MS,
  /** A completed operation record (no user id left on it) is removed after this long. */
  completedOperationMs: 30 * DAY_MS,
  /** Anonymous deletion events: kept for trend reporting, then removed. */
  eventMs: 3 * 365 * DAY_MS,
  /** Retained transaction parties: 8 years (Indian books-of-account retention). */
  retainedPartyMs: 8 * 366 * DAY_MS,
};

/** Retries before an operation is parked as failed_final for an operator. */
export const DELETION_MAX_ATTEMPTS = 8;
/** One worker's lease on an operation; a crashed worker's lease simply runs out. */
export const DELETION_LEASE_MS = 2 * 60 * 1000;
/** How often the background sweep retries unfinished operations. */
export const DELETION_SWEEP_INTERVAL_MS = 60 * 1000;
