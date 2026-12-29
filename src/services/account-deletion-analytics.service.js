import env from '../config/env.js';
import {
  DELETION_EVENT_STATUS,
  DELETION_EVENT_STATUSES,
  DELETION_REASONS,
  DELETION_REASON_LABELS,
} from '../constants/account-deletion.js';
import { AccountDeletionEvent } from '../models/account-deletion.model.js';
import { addCalendarDays, businessDayOf, isCalendarDay, startOfBusinessDay } from '../utils/business-date.js';
import { ERROR_CODES, badRequest } from '../utils/errors.js';
import { pageMeta, pageParams } from '../utils/pagination.js';

/**
 * Account Deletions (Admin Portal): counts, reasons, trend and records of
 * the ANONYMOUS deletion events. Nothing here can name the person: the
 * events hold no user id, name, phone or email, and the free-text feedback
 * is never returned. All figures are aggregated in MongoDB; days are IST.
 */

/** Longest period one request may cover (about three years, the event retention). */
export const DELETION_MAX_RANGE_DAYS = 1100;
/** Most rows one CSV export may hold. */
export const DELETION_EXPORT_MAX_ROWS = 50_000;
const GRANULARITIES = ['day', 'week', 'month'];

const fail = (message) => {
  throw badRequest(ERROR_CODES.VALIDATION_ERROR, message);
};
const optionalOneOf = (value, list, label) => {
  if (value === undefined || value === '' || value === 'all') return null;
  if (!list.includes(value)) fail(`${label} must be one of: ${list.join(', ')}`);
  return value;
};
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** ?from&to&granularity (default: the 30 IST days ending today). */
export const validateDeletionQuery = (query = {}, now = new Date()) => {
  for (const key of ['from', 'to']) {
    if (query[key] !== undefined && query[key] !== '' && !isCalendarDay(query[key])) fail(`${key} must be a date written yyyy-mm-dd`);
  }
  const to = query.to || businessDayOf(now);
  const from = query.from || addCalendarDays(to, -29);
  if (from > to) fail('from must not be after to');
  if (addCalendarDays(from, DELETION_MAX_RANGE_DAYS - 1) < to) fail(`The period must be at most ${DELETION_MAX_RANGE_DAYS} days`);
  return { from, to, granularity: optionalOneOf(query.granularity, GRANULARITIES, 'granularity') };
};

/** The records list: the period plus search (reason), status, dir and page. */
export const validateDeletionRecordsQuery = (query = {}, now = new Date()) => {
  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (search.length > 100) fail('search must be at most 100 characters');
  return {
    ...validateDeletionQuery(query, now),
    search,
    status: optionalOneOf(query.status, DELETION_EVENT_STATUSES, 'status'),
    dir: optionalOneOf(query.dir, ['asc', 'desc'], 'dir') ?? 'desc',
    ...pageParams(query),
  };
};

const daysIn = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
const range = (from, to) => ({ $gte: startOfBusinessDay(from), $lt: startOfBusinessDay(addCalendarDays(to, 1)) });

/** Chart bucket for a period when none is asked for (Share Analytics' rule). */
export const autoGranularity = (from, to) => {
  const n = daysIn(from, to);
  return n <= 45 ? 'day' : n <= 200 ? 'week' : 'month';
};

/** Monday of [day]'s week (IST calendar). */
const mondayOf = (day) => {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addCalendarDays(day, -((weekday + 6) % 7));
};

/** Every bucket key of the period, so the chart has a point for empty days too. */
const bucketKeys = (from, to, granularity) => {
  const keys = [];
  if (granularity === 'month') {
    let [y, m] = from.split('-').map(Number);
    const [ty, tm] = to.split('-').map(Number);
    while (y < ty || (y === ty && m <= tm)) {
      keys.push(`${y}-${String(m).padStart(2, '0')}`);
      m += 1;
      if (m > 12) { m = 1; y += 1; }
    }
    return keys;
  }
  const step = granularity === 'week' ? 7 : 1;
  for (let d = granularity === 'week' ? mondayOf(from) : from; d <= to; d = addCalendarDays(d, step)) keys.push(d);
  return keys;
};

/** The bucket a deletion falls in, as an IST day / Monday / month string. */
const bucketExpr = (granularity) => {
  if (granularity === 'month') return { $dateToString: { date: '$deletedAt', format: '%Y-%m', timezone: env.businessTimezone } };
  if (granularity === 'day') return { $dateToString: { date: '$deletedAt', format: '%Y-%m-%d', timezone: env.businessTimezone } };
  return {
    $dateToString: {
      date: { $dateTrunc: { date: '$deletedAt', unit: 'week', startOfWeek: 'monday', timezone: env.businessTimezone } },
      format: '%Y-%m-%d',
      timezone: env.businessTimezone,
    },
  };
};

const percent = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

/**
 * GET /api/admin/account-deletions: KPI cards, reason split and trend.
 *  totalDeleted  every completed deletion still on record (3-year retention)
 *  thisMonth     completed in the current IST calendar month
 *  thisWeek      completed in the current IST week (Monday first)
 *  successRate   completed / (completed + failed) among the period's requests
 *  reasons       the period's completed deletions by reason (every reason, zeros too)
 *  trend         the period's completed deletions per bucket (zero-filled)
 */
export const accountDeletionSummary = async (q, now = new Date()) => {
  const today = businessDayOf(now);
  const monthStart = `${today.slice(0, 7)}-01`;
  const weekStart = mondayOf(today);
  const granularity = q.granularity ?? autoGranularity(q.from, q.to);
  const deleted = { status: DELETION_EVENT_STATUS.DELETED };

  const [totalDeleted, thisMonth, thisWeek, outcomes, reasonRows, trendRows] = await Promise.all([
    AccountDeletionEvent.countDocuments(deleted),
    AccountDeletionEvent.countDocuments({ ...deleted, deletedAt: { $gte: startOfBusinessDay(monthStart) } }),
    AccountDeletionEvent.countDocuments({ ...deleted, deletedAt: { $gte: startOfBusinessDay(weekStart) } }),
    AccountDeletionEvent.aggregate([{ $match: { requestedAt: range(q.from, q.to) } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    AccountDeletionEvent.aggregate([{ $match: { ...deleted, deletedAt: range(q.from, q.to) } }, { $group: { _id: '$reason', n: { $sum: 1 } } }]),
    AccountDeletionEvent.aggregate([
      { $match: { ...deleted, deletedAt: range(q.from, q.to) } },
      { $group: { _id: bucketExpr(granularity), n: { $sum: 1 } } },
    ]),
  ]);

  const byStatus = Object.fromEntries(outcomes.map((r) => [r._id, r.n]));
  const completed = byStatus[DELETION_EVENT_STATUS.DELETED] ?? 0;
  const failed = byStatus[DELETION_EVENT_STATUS.FAILED] ?? 0;
  const byReason = Object.fromEntries(reasonRows.map((r) => [r._id, r.n]));
  const reasonTotal = reasonRows.reduce((sum, r) => sum + r.n, 0);
  const byBucket = Object.fromEntries(trendRows.map((r) => [r._id, r.n]));

  return {
    updatedAt: now.toISOString(),
    today,
    from: q.from,
    to: q.to,
    granularity,
    kpis: {
      totalDeleted,
      thisMonth,
      thisWeek,
      successRate: completed + failed > 0 ? percent(completed, completed + failed) : null,
    },
    period: {
      requested: completed + failed + (byStatus[DELETION_EVENT_STATUS.PENDING] ?? 0),
      deleted: completed,
      failed,
      pending: byStatus[DELETION_EVENT_STATUS.PENDING] ?? 0,
    },
    reasons: DELETION_REASONS.map((reason) => ({
      reason,
      label: DELETION_REASON_LABELS[reason],
      count: byReason[reason] ?? 0,
      percent: percent(byReason[reason] ?? 0, reasonTotal),
    })),
    trend: bucketKeys(q.from, q.to, granularity).map((key) => ({ key, count: byBucket[key] ?? 0 })),
  };
};

/** Reason keys whose label (or key) contains [search], case ignored. */
const reasonsMatching = (search) => {
  const rx = new RegExp(escapeRegex(search), 'i');
  return DELETION_REASONS.filter((r) => rx.test(DELETION_REASON_LABELS[r]) || rx.test(r));
};

const recordsMatch = (q) => ({
  requestedAt: range(q.from, q.to),
  ...(q.status && { status: q.status }),
  ...(q.search && { reason: { $in: reasonsMatching(q.search) } }),
});

/** One table row: when, why and how it ended - nothing about who. */
const toRecord = (doc) => ({
  id: String(doc._id),
  deletedAt: doc.deletedAt ? doc.deletedAt.toISOString() : null,
  requestedAt: doc.requestedAt.toISOString(),
  reason: doc.reason,
  reasonLabel: DELETION_REASON_LABELS[doc.reason] ?? doc.reason,
  status: doc.status,
});
const RECORD_FIELDS = { reason: 1, status: 1, requestedAt: 1, deletedAt: 1 };

/** GET /api/admin/account-deletions/records: one page (25), newest first by default. */
export const listAccountDeletionRecords = async (q) => {
  const match = recordsMatch(q);
  const dir = q.dir === 'asc' ? 1 : -1;
  const [rows, total] = await Promise.all([
    AccountDeletionEvent.find(match, RECORD_FIELDS).sort({ requestedAt: dir, _id: dir }).skip(q.skip).limit(q.pageSize).lean(),
    AccountDeletionEvent.countDocuments(match),
  ]);
  return { records: rows.map(toRecord), pagination: pageMeta(q.page, q.pageSize, total) };
};

const csvCell = (value) => {
  const text = String(value ?? '');
  // Leading = + - @ would run as a formula in a spreadsheet.
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** "29/12/2026, 03:40 PM" in IST - the portal's table format. */
const istStamp = (date) => {
  if (!date) return '';
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: env.businessTimezone, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true,
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  return `${parts.day}/${parts.month}/${parts.year}, ${parts.hour}:${parts.minute} ${String(parts.dayPeriod).toUpperCase()}`;
};

const STATUS_LABEL = { deleted: 'Deleted', pending: 'Pending', failed: 'Failed' };

/**
 * GET /api/admin/account-deletions/export: the filtered records as CSV -
 * Deleted At (IST), Reason, Status. Privacy-safe by construction: the
 * events have nothing else to export.
 */
export const exportAccountDeletionRecords = async (q) => {
  const match = recordsMatch(q);
  const dir = q.dir === 'asc' ? 1 : -1;
  const rows = await AccountDeletionEvent.find(match, RECORD_FIELDS).sort({ requestedAt: dir, _id: dir }).limit(DELETION_EXPORT_MAX_ROWS).lean();
  const lines = ['#,Deleted At (IST),Reason,Status'];
  rows.forEach((doc, i) => {
    lines.push([i + 1, istStamp(doc.deletedAt ?? doc.requestedAt), DELETION_REASON_LABELS[doc.reason] ?? doc.reason, STATUS_LABEL[doc.status] ?? doc.status].map(csvCell).join(','));
  });
  return { csv: `${lines.join('\n')}\n`, rows: rows.length, truncated: rows.length === DELETION_EXPORT_MAX_ROWS };
};

export default { validateDeletionQuery, validateDeletionRecordsQuery, accountDeletionSummary, listAccountDeletionRecords, exportAccountDeletionRecords };
