import mongoose from 'mongoose';

import { CALL_STATUSES, COMMENTS_MAX_LENGTH, PREFERRED_TIMES } from '../models/call-request.model.js';
import { addCalendarDays, isCalendarDay, startOfBusinessDay } from '../utils/business-date.js';
import { ERROR_CODES, badRequest } from '../utils/errors.js';

const fail = (message) => {
  throw badRequest(ERROR_CODES.VALIDATION_ERROR, message);
};

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const assertObjectId = (value, label = 'id') => {
  if (typeof value !== 'string' || !mongoose.isValidObjectId(value)) fail(`${label} must be a valid id`);
  return value;
};

/**
 * POST /api/call-requests. Only preferredTime and idempotencyKey are read:
 * name, phone, products and userId in the body are ignored, never trusted.
 * cartItemIds is informational - the server cart is the truth.
 */
export const validateCreateCallRequest = (body) => {
  if (!isPlainObject(body)) fail('A JSON body is required');
  if (!PREFERRED_TIMES.includes(body.preferredTime)) {
    fail(`preferredTime must be one of: ${PREFERRED_TIMES.join(', ')}`);
  }

  let idempotencyKey = null;
  if (body.idempotencyKey !== undefined && body.idempotencyKey !== null && body.idempotencyKey !== '') {
    if (typeof body.idempotencyKey !== 'string') fail('idempotencyKey must be a string');
    idempotencyKey = body.idempotencyKey.trim();
    if (idempotencyKey === '' || idempotencyKey.length > 100) fail('idempotencyKey must be 1 to 100 characters');
  }

  if (body.cartItemIds !== undefined && body.cartItemIds !== null && !Array.isArray(body.cartItemIds)) {
    fail('cartItemIds must be an array');
  }

  return { preferredTime: body.preferredTime, idempotencyKey };
};

const positiveInt = (value, label) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) fail(`${label} must be a positive integer`);
  return n;
};

/** A yyyy-mm-dd is a business (IST) day; anything else must be a full date-time. */
const dateParam = (value, label, endOfDay) => {
  if (isCalendarDay(value)) {
    return endOfDay
      ? new Date(startOfBusinessDay(addCalendarDays(value, 1)).getTime() - 1)
      : startOfBusinessDay(value);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) fail(`${label} must be a date`);
  return date;
};

const present = (value) => value !== undefined && value !== null && value !== '';

/** GET /api/admin/call-requests */
export const validateListQuery = (query = {}) => {
  const out = {};
  if (present(query.page)) out.page = positiveInt(query.page, 'page');
  if (present(query.pageSize)) out.pageSize = positiveInt(query.pageSize, 'pageSize');
  if (present(query.search)) out.search = String(query.search).slice(0, 100);
  if (present(query.productId)) out.productId = assertObjectId(String(query.productId), 'productId');
  if (present(query.preferredTime)) {
    if (!PREFERRED_TIMES.includes(query.preferredTime)) fail(`preferredTime must be one of: ${PREFERRED_TIMES.join(', ')}`);
    out.preferredTime = query.preferredTime;
  }
  if (present(query.status)) {
    if (!CALL_STATUSES.includes(query.status)) fail(`status must be one of: ${CALL_STATUSES.join(', ')}`);
    out.status = query.status;
  }
  if (present(query.from)) out.from = dateParam(String(query.from), 'from', false);
  if (present(query.to)) out.to = dateParam(String(query.to), 'to', true);
  return out;
};

/** PATCH /api/admin/call-requests/:id/complete */
export const validateComplete = (body) => {
  const raw = isPlainObject(body) ? body.comments : undefined;
  if (typeof raw !== 'string') fail('comments is required');
  const comments = raw.trim();
  if (comments.length < 1 || comments.length > COMMENTS_MAX_LENGTH) {
    fail(`comments must be 1 to ${COMMENTS_MAX_LENGTH} characters`);
  }
  return { comments };
};
