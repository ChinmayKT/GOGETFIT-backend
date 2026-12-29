import { DELETE_CONFIRMATION_PHRASE, DELETION_FEEDBACK_MAX, DELETION_REASONS } from '../constants/account-deletion.js';
import { ERROR_CODES, badRequest } from '../utils/errors.js';

const fail = (message) => {
  throw badRequest(ERROR_CODES.VALIDATION_ERROR, message);
};

/**
 * POST /api/account/delete body: { reason, feedback?, confirmation }.
 * No user id is accepted - the account is always the signed-in one.
 */
export const validateDeletionRequest = (body = {}) => {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) fail('Body must be a JSON object');
  const unknown = Object.keys(body).filter((k) => !['reason', 'feedback', 'confirmation'].includes(k));
  if (unknown.length) fail(`Unknown field: ${unknown[0]}`);

  if (body.confirmation !== DELETE_CONFIRMATION_PHRASE) fail(`Type ${DELETE_CONFIRMATION_PHRASE} to confirm`);
  if (!DELETION_REASONS.includes(body.reason)) fail(`reason must be one of: ${DELETION_REASONS.join(', ')}`);

  let feedback = null;
  if (body.feedback !== undefined && body.feedback !== null) {
    if (typeof body.feedback !== 'string') fail('feedback must be text');
    const trimmed = body.feedback.trim();
    if ([...trimmed].length > DELETION_FEEDBACK_MAX) fail(`feedback must be at most ${DELETION_FEEDBACK_MAX} characters`);
    feedback = trimmed === '' ? null : trimmed;
  }
  return { reason: body.reason, feedback };
};

export default { validateDeletionRequest };
