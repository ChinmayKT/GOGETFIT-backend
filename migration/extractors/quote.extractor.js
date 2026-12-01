import { query } from '../config/mariadb.js';
import { migrationEnv } from '../config/migration.env.js';

/** Read-only extraction of m_quote (quote_id, quote), in quote_id order. */
export const countQuotes = async (table = migrationEnv.quoteTable) =>
  Number((await query('SELECT COUNT(*) AS total FROM ??', [table]))[0].total);

export const extractQuotes = async (table = migrationEnv.quoteTable) =>
  query('SELECT quote_id, quote FROM ?? ORDER BY quote_id ASC', [table]);
