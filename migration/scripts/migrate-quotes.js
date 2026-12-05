/**
 * Migrates the legacy motivational quotes (m_quote) into the quotes
 * collection.
 *
 *   npm run migrate:quotes              # dry run (report only)
 *   npm run migrate:quotes -- --apply   # write
 *   ... --from-api                      # read the legacy app's own public
 *                                       # GET <legacy api>/api/GetQuotes
 *                                       # instead, when MySQL is unreachable
 *
 * MySQL is read-only throughout and the production-database rail applies.
 * Safe to re-run: identity is the legacy quote_id (both sources return it).
 */
import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import logger from '../../src/config/logger.js';
import Quote from '../../src/models/quote.model.js';
import { closePool } from '../config/mariadb.js';
import { assertMigrationEnv, describeMysqlTarget, migrationEnv } from '../config/migration.env.js';
import { isProductionMode } from '../config/production-target.js';
import { countQuotes, extractQuotes } from '../extractors/quote.extractor.js';
import { loadQuotes } from '../loaders/quote.loader.js';

const LEGACY_API = (process.env.MIGRATION_LEGACY_API_BASE_URL || 'https://apitest.gogetfitonline.com/').replace(/\/?$/, '/');

/** The legacy app's own read: { quotes: [{ quote_id, quote }] }. */
const fromLegacyApi = async () => {
  const res = await fetch(`${LEGACY_API}api/GetQuotes`, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`Legacy GetQuotes answered HTTP ${res.status}`);
  const body = await res.json();
  const list = body.quotes ?? body.Quotes;
  if (!Array.isArray(list)) throw new Error('Legacy GetQuotes returned no quotes list');
  return list;
};

export const runQuoteMigration = async ({ apply = false, fromApi = false } = {}) => {
  const dryRun = !apply;
  const runId = `quotes-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 6)}`;
  const from = fromApi ? `${LEGACY_API}api/GetQuotes` : `${describeMysqlTarget()} ${migrationEnv.quoteTable}`;
  logger.info(`Quote migration (${dryRun ? 'DRY RUN' : 'APPLY'}) from ${from} [read-only] into ${mongoose.connection.name}`);

  const sourceCount = fromApi ? null : await countQuotes();
  const rows = fromApi ? await fromLegacyApi() : await extractQuotes();
  const before = await Quote.countDocuments();
  const s = await loadQuotes(rows, { dryRun, runId });
  const after = await Quote.countDocuments();
  logger.info(
    [
      '',
      '────────── QUOTE MIGRATION (m_quote → quotes) ──────────',
      `mode      : ${dryRun ? 'DRY RUN (no writes)' : 'APPLY'}`,
      `source    : ${from}${sourceCount === null ? '' : ` (${sourceCount} rows)`}`,
      `target    : ${mongoose.connection.name}.quotes (${before} before → ${after} after)`,
      `read      : ${s.read}`,
      `${dryRun ? 'would create' : 'created     '}: ${s.created}`,
      `${dryRun ? 'would update' : 'updated     '}: ${s.updated}`,
      `unchanged : ${s.unchanged}`,
      `failed    : ${s.failed.length}${s.failed.length ? ` -> ${s.failed.map((f) => `#${f.quoteId} ${f.reason}`).join('; ')}` : ''}`,
      '─────────────────────────────────────────────────────────',
    ].join('\n'),
  );
  return s;
};

const isEntryPoint = process.argv[1] && process.argv[1].endsWith('migrate-quotes.js');
if (isEntryPoint) {
  const apply = process.argv.includes('--apply');
  const fromApi = process.argv.includes('--from-api');
  Promise.resolve()
    .then(() => {
      if (fromApi && isProductionMode()) {
        throw new Error('Refusing: production quotes are migrated from m_quote, not the legacy API');
      }
      assertMigrationEnv({ requireMysql: !fromApi });
    })
    .then(() => mongoose.connect(process.env.MONGODB_URI))
    .then(() => (process.argv.includes('--apply') ? Quote.createIndexes() : null))
    .then(() => runQuoteMigration({ apply, fromApi }))
    .catch((error) => {
      logger.error(`Quote migration failed: ${error.message}`);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closePool().catch(() => {});
      await mongoose.connection.close().catch(() => {});
    });
}

export default runQuoteMigration;
