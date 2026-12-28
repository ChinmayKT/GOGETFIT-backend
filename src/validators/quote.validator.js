import { QUOTE_TEXT_MAX } from '../models/quote.model.js';
import { ERROR_CODES, badRequest } from '../utils/errors.js';

const fail = (message) => {
  throw badRequest(ERROR_CODES.VALIDATION_ERROR, message);
};

/** POST and PATCH/PUT: { text } - required, trimmed, non-blank, at most QUOTE_TEXT_MAX. */
export const validateQuoteBody = (body = {}) => {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) fail('A JSON body is required');
  if (typeof body.text !== 'string') fail('text is required');
  const text = body.text.trim().replace(/\s+/g, ' ');
  if (text === '') fail('text cannot be empty');
  if (text.length > QUOTE_TEXT_MAX) fail(`text must be at most ${QUOTE_TEXT_MAX} characters`);
  return { text };
};

/**
 * ?search&page - search optional, at most 100 characters. page is passed on
 * as sent: pageParams reads it leniently (bad -> 1). Any pageSize is ignored:
 * every page is 25.
 */
export const validateQuoteSearchQuery = (query = {}) => {
  const raw = query.search;
  let search = '';
  if (raw !== undefined) {
    if (typeof raw !== 'string') fail('search must be a string');
    search = raw.trim();
    if (search.length > 100) fail('search must be at most 100 characters');
  }
  return { search, page: query.page };
};
