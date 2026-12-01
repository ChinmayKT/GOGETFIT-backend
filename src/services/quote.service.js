import mongoose from 'mongoose';

import Quote from '../models/quote.model.js';
import { ERROR_CODES, conflict } from '../utils/errors.js';
import { escapeRegex } from './enrolled-client.service.js';

const iso = (date) => (date ? new Date(date).toISOString() : null);

/** What the app reads (GET /api/quotes) - unchanged shape: { id, text }. */
export const toPublicQuote = (doc) => ({ id: String(doc._id), text: doc.text });

/** What the Admin Portal reads. */
export const toAdminQuote = (doc) => ({
  ...toPublicQuote(doc),
  legacyQuoteId: doc.legacy?.quoteId ?? null,
  updatedBy: doc.updatedBy?.profile?.name ?? null,
  createdAt: iso(doc.createdAt),
  updatedAt: iso(doc.updatedAt),
});

/**
 * Every quote matching [search] - text (case-insensitive, escaped), the
 * legacy quote id, or the Mongo id - legacy ones first in quote_id order,
 * then the ones added since, oldest first.
 */
export const findQuotes = async ({ search = '' } = {}) => {
  const term = String(search).trim();
  const or = [];
  if (term) {
    or.push({ text: new RegExp(escapeRegex(term), 'i') });
    if (/^\d+$/.test(term)) or.push({ 'legacy.quoteId': Number(term) });
    if (mongoose.isValidObjectId(term)) or.push({ _id: new mongoose.Types.ObjectId(term) });
  }
  return Quote.aggregate([
    { $match: or.length ? { $or: or } : {} },
    { $addFields: { _new: { $cond: [{ $ifNull: ['$legacy.quoteId', false] }, 0, 1] } } },
    { $sort: { _new: 1, 'legacy.quoteId': 1, createdAt: 1, _id: 1 } },
    { $project: { _new: 0 } },
    { $lookup: { from: 'users', localField: 'updatedBy', foreignField: '_id', as: 'updatedBy', pipeline: [{ $project: { 'profile.name': 1 } }] } },
    { $set: { updatedBy: { $first: '$updatedBy' } } },
  ]);
};

const withAdmin = (query) => query.populate('updatedBy', 'profile.name').lean();

export const getQuoteById = async (id) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const doc = await withAdmin(Quote.findById(id));
  return doc ? toAdminQuote(doc) : null;
};

/** Refuses a text another quote already has (case and spacing ignored). */
const assertUnique = async (text, exceptId = null) => {
  const same = await Quote.exists({
    text: new RegExp(`^${escapeRegex(text).replace(/ /g, '\\s+')}$`, 'i'),
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  });
  if (same) throw conflict(ERROR_CODES.QUOTE_DUPLICATE, 'This quote already exists');
};

export const createQuote = async ({ text }, adminId) => {
  await assertUnique(text);
  const doc = await Quote.create({ text, createdBy: adminId, updatedBy: adminId });
  return getQuoteById(doc._id);
};

/** New text for an existing quote (its legacy id is kept); null when there is none. */
export const updateQuote = async (id, { text }, adminId) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const current = await Quote.findById(id, { text: 1 }).lean();
  if (!current) return null;
  if (current.text !== text) await assertUnique(text, current._id);
  await Quote.updateOne({ _id: id }, { $set: { text, updatedBy: adminId } }, { runValidators: true });
  return getQuoteById(id);
};

/** Removes a quote for good; false when there is none. */
export const deleteQuote = async (id) => {
  if (!mongoose.isValidObjectId(id)) return false;
  return (await Quote.deleteOne({ _id: id })).deletedCount === 1;
};

/** Every quote for the app, in the admin order. */
export const listPublicQuotes = async () =>
  (await Quote.find({}, { text: 1 }).sort({ 'legacy.quoteId': 1, createdAt: 1, _id: 1 }).lean()).map(toPublicQuote);
