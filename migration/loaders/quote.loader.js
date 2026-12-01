import Quote, { QUOTE_TEXT_MAX } from '../../src/models/quote.model.js';
import { migrationEnv } from '../config/migration.env.js';

/**
 * m_quote -> quotes. Identity is (legacy.source, legacy.quoteId). Per row:
 * no document -> created; text differs -> updated; same -> unchanged; blank
 * or too long -> failed (reported, nothing written). MySQL is only read.
 */
export const transformLegacyQuote = (row, source = migrationEnv.source) => {
  const quoteId = Number(row.quote_id);
  if (!Number.isInteger(quoteId) || quoteId <= 0) return { error: 'quote_id is not a positive integer' };
  const text = row.quote === null || row.quote === undefined ? '' : String(row.quote).trim();
  if (!text) return { quoteId, error: 'quote is empty' };
  if (text.length > QUOTE_TEXT_MAX) return { quoteId, error: `quote longer than ${QUOTE_TEXT_MAX} characters` };
  return { quoteId, fields: { text, legacy: { source, quoteId } } };
};

export const loadQuotes = async (
  rows,
  { dryRun = true, source = migrationEnv.source, runId = null, version = migrationEnv.version, now = () => new Date() } = {},
) => {
  const s = { read: rows.length, created: 0, updated: 0, unchanged: 0, failed: [] };
  for (const row of rows) {
    const t = transformLegacyQuote(row, source);
    if (t.error) {
      s.failed.push({ quoteId: t.quoteId ?? row.quote_id ?? null, reason: t.error });
      continue;
    }
    try {
      const existing = await Quote.findOne({ 'legacy.source': source, 'legacy.quoteId': t.quoteId }).lean();
      if (existing && existing.text === t.fields.text) {
        s.unchanged += 1;
        continue;
      }
      if (existing) s.updated += 1;
      else s.created += 1;
      if (dryRun) continue;
      const migration = { runId, migratedAt: now(), version };
      await Quote.updateOne(
        { 'legacy.source': source, 'legacy.quoteId': t.quoteId },
        { $set: { ...t.fields, migration } },
        { upsert: true, runValidators: true },
      );
    } catch (error) {
      s.failed.push({ quoteId: t.quoteId, reason: error.message });
    }
  }
  return s;
};
