import { ERROR_CODES, badRequest } from '../utils/errors.js';

const fail = (message) => {
  throw badRequest(ERROR_CODES.VALIDATION_ERROR, message);
};

const OBJECT_ID = /^[a-f\d]{24}$/i;
const MAX_SEARCH = 100;
const MAX_REQUEST_ID = 100;

export const validateGroupSearch = (query = {}) => {
  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (search.length < 2) fail('search must be at least 2 characters');
  if (search.length > MAX_SEARCH) fail(`search must be at most ${MAX_SEARCH} characters`);
  return search;
};

/** The purchase decides plan, coach, seats and dates, so nothing else is accepted. */
export const validateAssignMembers = (body) => {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) fail('Request body must be an object');
  const unknown = Object.keys(body).filter((key) => !['userIds', 'requestId'].includes(key));
  if (unknown.length) fail(`Field(s) not accepted: ${unknown.join(', ')}`);

  const { userIds, requestId } = body;
  if (!Array.isArray(userIds) || userIds.length === 0) fail('userIds must list at least one member');
  if (!userIds.every((id) => typeof id === 'string' && OBJECT_ID.test(id))) fail('userIds must be valid ids');
  const ids = userIds.map((id) => id.toLowerCase());
  if (new Set(ids).size !== ids.length) fail('The same member was selected more than once');
  if (typeof requestId !== 'string' || requestId.trim() === '' || requestId.length > MAX_REQUEST_ID) fail('requestId is required');
  return { userIds: ids, requestId: requestId.trim() };
};
