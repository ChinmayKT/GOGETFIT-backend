import {
  createQuote,
  deleteQuote,
  findQuotes,
  getQuoteById,
  listPublicQuotes,
  toAdminQuote,
  updateQuote,
} from '../services/quote.service.js';
import { ERROR_CODES, notFound } from '../utils/errors.js';
import { validateQuoteBody, validateQuoteSearchQuery } from '../validators/quote.validator.js';

const quoteNotFound = () => notFound(ERROR_CODES.QUOTE_NOT_FOUND, 'Quote not found');

/** GET /api/quotes - public, read-only (as legacy GetQuotes was): one random quote, as a one-item list. */
export const getPublicQuotes = async (req, res, next) => {
  try {
    res.status(200).json({ success: true, data: { quotes: await listPublicQuotes() } });
  } catch (error) {
    next(error);
  }
};

/** GET /api/admin/quotes?search&page - 25 per page; total is every match, not the page. */
export const getAdminQuotes = async (req, res, next) => {
  try {
    const { rows, total, pagination } = await findQuotes(validateQuoteSearchQuery(req.query));
    res.status(200).json({ success: true, data: { quotes: rows.map(toAdminQuote), total, pagination } });
  } catch (error) {
    next(error);
  }
};

/** GET /api/admin/quotes/:id */
export const getAdminQuote = async (req, res, next) => {
  try {
    const quote = await getQuoteById(req.params.id);
    if (!quote) throw quoteNotFound();
    res.status(200).json({ success: true, data: { quote } });
  } catch (error) {
    next(error);
  }
};

/** POST /api/admin/quotes */
export const postQuote = async (req, res, next) => {
  try {
    const quote = await createQuote(validateQuoteBody(req.body), req.user._id);
    res.status(201).json({ success: true, message: 'Quote created', data: { quote } });
  } catch (error) {
    next(error);
  }
};

/** PATCH (or PUT) /api/admin/quotes/:id */
export const patchQuote = async (req, res, next) => {
  try {
    const quote = await updateQuote(req.params.id, validateQuoteBody(req.body), req.user._id);
    if (!quote) throw quoteNotFound();
    res.status(200).json({ success: true, message: 'Quote updated', data: { quote } });
  } catch (error) {
    next(error);
  }
};

/** DELETE /api/admin/quotes/:id */
export const removeQuote = async (req, res, next) => {
  try {
    if (!(await deleteQuote(req.params.id))) throw quoteNotFound();
    res.status(200).json({ success: true, message: 'Quote deleted' });
  } catch (error) {
    next(error);
  }
};
