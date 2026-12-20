import fs from 'node:fs';

import logger from '../../src/config/logger.js';

/**
 * Optional scope for the diet / workout plan stages: MIGRATION_PLAN_SCOPE_ALLOWLIST
 * names a batch allowlist CSV ("Legacy User ID" column). When set, only those
 * users' plans (and their date / meal / block rows) are extracted, transformed,
 * replayed and written, so a small top-up batch does not replay every client
 * already migrated. Unset = every plan, exactly as before.
 */
export const planScopeUserIds = (env = process.env) => {
  const csv = env.MIGRATION_PLAN_SCOPE_ALLOWLIST;
  if (!csv) return null;
  const [header, ...lines] = fs.readFileSync(csv, 'utf8').trim().split(/\r?\n/);
  const column = header.split(',').indexOf('Legacy User ID');
  if (column === -1) throw new Error(`${csv} has no "Legacy User ID" column`);
  const ids = new Set(lines.map((l) => Number(l.split(',')[column])));
  if ([...ids].some((id) => !Number.isInteger(id) || id <= 0)) throw new Error(`${csv} holds a non-integer Legacy User ID`);
  logger.info(`Plan scope: ${ids.size} legacy user(s) from ${csv}`);
  return ids;
};

/** Keeps the plans of scoped users; returns them with the set of kept plan ids. */
export const scopePlans = (plans, idKey, userIds, env = process.env) => {
  // MIGRATION_PLAN_EXCLUDE_IDS: comma-separated legacy plan ids held out of this
  // run (e.g. already-migrated plans changed in legacy since, which need a
  // separate decision rather than an overwrite).
  const excluded = new Set(String(env.MIGRATION_PLAN_EXCLUDE_IDS ?? '').split(',').map((s) => Number(s.trim())).filter(Boolean));
  if (excluded.size) logger.info(`Plan scope: excluding legacy plan id(s) ${[...excluded].join(', ')}`);
  const kept = plans.filter((p) => (!userIds || userIds.has(Number(p.user_id))) && !excluded.has(Number(p[idKey])));
  return { plans: kept, planIds: new Set(kept.map((p) => Number(p[idKey]))), narrowed: kept.length !== plans.length };
};

/** Keeps the rows that belong to a kept plan. */
export const byPlan = (rows, idKey, planIds, narrowed = true) => (narrowed ? rows.filter((r) => planIds.has(Number(r[idKey]))) : rows);
