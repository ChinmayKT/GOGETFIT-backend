import mongoose from 'mongoose';

/** Upper bound for one quote (legacy m_quote had none; this is generous). */
export const QUOTE_TEXT_MAX = 500;

/**
 * Historical identity of a quote migrated from legacy m_quote. Absent on
 * quotes created later - never invented.
 */
const legacySchema = new mongoose.Schema(
  {
    source: { type: String, required: true },
    quoteId: { type: Number, required: true },
  },
  { _id: false },
);

/** Which migration run wrote a migrated quote. */
const migrationSchema = new mongoose.Schema(
  {
    runId: { type: String, default: null },
    migratedAt: { type: Date, default: null },
    version: { type: Number, default: null },
  },
  { _id: false },
);

/**
 * One motivational quote - the new home of legacy m_quote (quote_id, quote).
 * Plain text, as legacy; the app shows one at random per launch. Managed in
 * the Admin Portal (/api/admin/quotes). Legacy itself holds a few duplicate
 * texts, so there is no unique index on text: the service refuses a new or
 * changed text that already exists instead.
 */
const quoteSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true, maxlength: QUOTE_TEXT_MAX },
    legacy: { type: legacySchema, default: undefined },
    migration: { type: migrationSchema, default: undefined },
    /** The authenticated administrator - never a value supplied by the browser. */
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, immutable: true },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, versionKey: false, collection: 'quotes' },
);

/** One document per legacy row: what makes the migration re-runnable. */
quoteSchema.index(
  { 'legacy.source': 1, 'legacy.quoteId': 1 },
  { unique: true, name: 'uniq_legacy_quote', partialFilterExpression: { 'legacy.quoteId': { $exists: true } } },
);

export const Quote = mongoose.model('Quote', quoteSchema);
export default Quote;
