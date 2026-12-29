import { log } from '../logging/index.js';
import {
  accountDeletionSummary,
  exportAccountDeletionRecords,
  listAccountDeletionRecords,
  validateDeletionQuery,
  validateDeletionRecordsQuery,
} from '../services/account-deletion-analytics.service.js';
import { deletionEligibility, deletionStatusOf, requestAccountDeletion } from '../services/account-deletion.service.js';
import { ERROR_CODES, notFound } from '../utils/errors.js';
import { validateDeletionRequest } from '../validators/account-deletion.validator.js';

/**
 * GET /api/account/deletion-eligibility - whether the signed-in account may
 * be deleted now. The app asks before showing the flow, so a coach with live
 * clients is told at once (the delete request refuses it again).
 */
export const getDeletionEligibility = async (req, res, next) => {
  try {
    const result = await deletionEligibility(req.user);
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/account/delete - deletes the signed-in account. 200 once the
 * account and its personal data are gone; 503 ACCOUNT_DELETION_PENDING with
 * details.statusToken when the server is still retrying.
 */
export const postAccountDeletion = async (req, res, next) => {
  try {
    const input = validateDeletionRequest(req.body);
    const result = await requestAccountDeletion(req.user, input);
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

/** GET /api/account/deletion-status/:token - no account needed (it is being deleted). */
export const getDeletionStatus = async (req, res, next) => {
  try {
    const status = await deletionStatusOf(req.params.token);
    if (!status) throw notFound(ERROR_CODES.ACCOUNT_DELETION_NOT_FOUND, 'Unknown deletion');
    res.status(200).json({ success: true, data: { status } });
  } catch (error) {
    next(error);
  }
};

// ─── Admin Portal ───────────────────────────────────────────────────────────

export const getAdminAccountDeletions = async (req, res, next) => {
  try {
    res.json({ success: true, data: await accountDeletionSummary(validateDeletionQuery(req.query)) });
  } catch (error) {
    next(error);
  }
};

export const getAdminAccountDeletionRecords = async (req, res, next) => {
  try {
    res.json({ success: true, data: await listAccountDeletionRecords(validateDeletionRecordsQuery(req.query)) });
  } catch (error) {
    next(error);
  }
};

/** CSV download; each export is audited (which admin, which filters, how many rows). */
export const getAdminAccountDeletionExport = async (req, res, next) => {
  try {
    const q = validateDeletionRecordsQuery(req.query);
    const { csv, rows, truncated } = await exportAccountDeletionRecords(q);
    log('info', 'ADMIN_ACCOUNT_DELETIONS_EXPORTED', {
      admin: { id: String(req.user._id) },
      export: { from: q.from, to: q.to, status: q.status, search: q.search || null, rows, truncated },
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="account-deletions-${q.from}-to-${q.to}.csv"`);
    res.status(200).send(csv);
  } catch (error) {
    next(error);
  }
};
