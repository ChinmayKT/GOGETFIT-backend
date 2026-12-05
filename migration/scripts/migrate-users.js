/**
 * Legacy m_user -> MongoDB User migration.
 *
 *   node migration/scripts/migrate-users.js                 # dry run (default)
 *   node migration/scripts/migrate-users.js --apply         # write to MongoDB
 *   node migration/scripts/migrate-users.js --limit 100     # bounded rehearsal
 *   node migration/scripts/migrate-users.js --run-id my-run # reuse a run id
 *
 * Pipeline: extract -> transform -> group by phone -> detect conflicts ->
 * apply recorded resolutions -> validate -> load -> report.
 *
 * Dry run is the default. Nothing is ever written to MariaDB.
 */
import crypto from 'node:crypto';

import mongoose from 'mongoose';

import logger from '../../src/config/logger.js';
import User from '../../src/models/user.model.js';
import MigrationConflict, {
  CONFLICT_STATUS,
  CONFLICT_TYPES,
} from '../../src/models/migration-conflict.model.js';
import { closePool } from '../config/mariadb.js';
import { assertMigrationEnv, describeMysqlTarget, migrationEnv } from '../config/migration.env.js';
import { assertProductionConnection, describeTargets, isProductionMode } from '../config/production-target.js';
import { buildEligibilityManifest, loadAllowlist } from '../extractors/eligibility.extractor.js';
import { extractUsersArray } from '../extractors/user.extractor.js';
import { transformLegacyUser } from '../transformers/user.transformer.js';
import { detectConflicts, persistConflicts } from '../identity/conflict-detector.js';
import { partitionAgainstExisting } from '../identity/existing-identity-check.js';
import { applyResolution, markConflictApplied } from '../identity/conflict-resolver.js';
import { validateBatch } from '../validators/migration.validator.js';
import { loadUsers } from '../loaders/user.loader.js';
import {
  createReport,
  finishReport,
  printSummary,
  writeReport,
} from '../reports/migration-report.js';

export const parseArgs = (argv) => {
  const args = { apply: false, limit: null, runId: null, eligible: false, manifestFingerprint: null };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apply') args.apply = true;
    else if (arg === '--limit') args.limit = Number.parseInt(argv[++index], 10);
    else if (arg === '--run-id') args.runId = argv[++index];
    else if (arg === '--eligible') args.eligible = true;
    else if (arg.startsWith('--manifest-fingerprint=')) args.manifestFingerprint = arg.slice('--manifest-fingerprint='.length);
    else if (arg.startsWith('--allowlist=')) args.allowlist = arg.slice('--allowlist='.length);
  }

  return args;
};

/**
 * Narrows whole-table identity results to the eligible users. Conflicts are
 * detected across EVERY legacy account first, so an eligible user who shares
 * a phone with a non-eligible account is still caught; only then are the
 * candidates and the conflicts that matter to this run kept.
 */
export const scopeToEligible = ({ migratable, conflicts, duplicateGroups }, eligibleUserIds) => {
  const isEligible = (id) => eligibleUserIds.has(Number(id));
  return {
    migratable: migratable.filter((member) => isEligible(member.legacyUserId)),
    conflicts: conflicts.filter((conflict) => conflict.legacyUserIds.some(isEligible)),
    duplicateGroups: duplicateGroups.filter((group) => group.members.some((m) => isEligible(m.legacyUserId))),
  };
};

export const runMigration = async ({
  apply = false,
  limit = null,
  runId = null,
  eligibleUserIds = null,
  manifestFingerprint = null,
} = {}) => {
  const id = runId || `run-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const dryRun = !apply;
  const scoped = eligibleUserIds instanceof Set;

  if (isProductionMode()) {
    if (!scoped || !manifestFingerprint) throw new Error('Production user migration requires the eligible-user manifest and its fingerprint');
    if (limit !== null) throw new Error('--limit is not allowed in production mode');
  }

  const report = createReport(id, {
    dryRun,
    source: migrationEnv.source,
    database: migrationEnv.mysql.database,
  });
  report.targets = describeTargets();
  if (scoped) {
    report.eligibility = { users: eligibleUserIds.size, fingerprint: manifestFingerprint };
  }

  logger.info(`Migration run ${id} (${dryRun ? 'DRY RUN' : 'APPLY'}) from ${describeMysqlTarget()}`);
  logger.info(`legacy.source will be recorded as "${migrationEnv.source}"`);

  // STEP 1: extract (read-only).
  const rows = await extractUsersArray({ limit });
  report.extracted = rows.length;
  report.counts.legacyRows = rows.length;
  logger.info(`Extracted ${rows.length} legacy rows`);

  // STEP 2 + 7: transform and normalize phones.
  const transformed = rows.map((row) => transformLegacyUser(row));
  report.transformed = transformed.length;
  report.counts.transformed = transformed.length;

  // STEP 3 + 4 + 5: classify missing/invalid phones and duplicate phone groups.
  // Always across the whole extracted table; then, for an eligibility-scoped
  // run, narrowed to the eligible users (see scopeToEligible).
  const detected = detectConflicts(transformed);
  const { migratable, conflicts, duplicateGroups } = scoped
    ? scopeToEligible(detected, eligibleUserIds)
    : detected;
  const inScope = (legacyUserId) => !scoped || eligibleUserIds.has(Number(legacyUserId));
  if (scoped) {
    const found = new Set(transformed.map((t) => Number(t.legacyUserId)));
    report.counts.eligibleNotFoundInSource = [...eligibleUserIds].filter((u) => !found.has(u)).length;
  }

  report.conflicts.total = conflicts.length;
  for (const conflict of conflicts) {
    report.conflicts.byType[conflict.type] = (report.conflicts.byType[conflict.type] || 0) + 1;
  }

  report.counts.duplicatePhoneUsers = duplicateGroups.reduce(
    (total, group) => total + group.members.filter((member) => inScope(member.legacyUserId)).length,
    0,
  );
  if (scoped) {
    report.counts.duplicatePhoneGroups = duplicateGroups.length;
    report.counts.duplicatePhoneAccountsInGroups = duplicateGroups.reduce((t, g) => t + g.members.length, 0);
  }
  report.counts.invalidPhone = conflicts.filter(
    (conflict) => conflict.type === CONFLICT_TYPES.INVALID_LEGACY_PHONE,
  ).length;
  report.counts.missingPhone = conflicts.filter(
    (conflict) => conflict.type === CONFLICT_TYPES.MISSING_LEGACY_PHONE,
  ).length;

  // A dry run writes nothing - not even conflict records.
  const persisted = apply ? await persistConflicts(id, conflicts) : { created: 0, existing: 0 };
  report.conflicts.created = persisted.created;
  report.conflicts.existing = persisted.existing;
  if (!apply) report.notes.push(`Dry run: ${conflicts.length} conflict(s) reported, not persisted`);

  if (duplicateGroups.length > 0) {
    logger.warn(
      `${duplicateGroups.length} duplicate-phone group(s) covering ${report.counts.duplicatePhoneUsers} legacy account(s). None are migrated until resolved.`,
    );
  }

  // STEP 6: admit only duplicate-group members that carry a recorded decision.
  const resolvedConflicts = await MigrationConflict.find({
    status: CONFLICT_STATUS.RESOLVED,
    phone: { $in: duplicateGroups.map((group) => group.phone) },
  });

  const admittedFromResolutions = [];

  for (const conflict of resolvedConflicts) {
    const group = duplicateGroups.find((candidate) => candidate.phone === conflict.phone);
    if (!group) continue;

    const { admitted, excluded } = applyResolution(conflict, group.members);
    const admittedInScope = admitted.filter((member) => inScope(member.legacyUserId));
    if (admittedInScope.length < admitted.length) {
      report.notes.push(
        `Conflict ${conflict._id} (${conflict.phone}) admits non-eligible user(s) ${admitted.filter((m) => !inScope(m.legacyUserId)).map((m) => m.legacyUserId).join(', ')}; not migrated in this run`,
      );
    }
    admittedFromResolutions.push(...admittedInScope);

    report.notes.push(
      `Conflict ${conflict._id} (${conflict.phone}) resolved via ${conflict.resolution.strategy}: admitted ${admitted.map((member) => member.legacyUserId).join(', ') || 'none'}; excluded ${excluded.join(', ') || 'none'}`,
    );

    if (apply) await markConflictApplied(conflict._id);
  }

  report.counts.admittedByResolution = admittedFromResolutions.length;

  const candidates = [...migratable, ...admittedFromResolutions];
  report.migratable = candidates.length;
  report.counts.eligible = candidates.length;

  // STEP 8: validate before any write.
  const validation = validateBatch(candidates, { source: migrationEnv.source });
  report.validation.invalid = validation.invalid;
  report.validation.duplicateWithinBatch = validation.duplicateWithinBatch;

  if (!validation.valid) {
    report.counts.errors = validation.invalid.length + validation.duplicateWithinBatch.length;
    logger.error(
      `Validation failed: ${validation.invalid.length} invalid record(s), ${validation.duplicateWithinBatch.length} in-batch duplicate phone(s). Nothing was written.`,
    );
    report.notes.push('Aborted before load: validation failed');
    report.conflicts.pending = await MigrationConflict.countDocuments({
      status: CONFLICT_STATUS.PENDING,
    });
    finishReport(report);
    printSummary(report);
    return { report, aborted: true };
  }

  // Partition against what MongoDB already holds, so already-migrated accounts
  // and phone collisions with a different user are excluded and reported
  // before the write rather than surfacing as anonymous skips afterwards.
  const partition = await partitionAgainstExisting(candidates, { source: migrationEnv.source });

  report.counts.alreadyMigrated = partition.alreadyMigrated.length;
  report.counts.phoneCollision = partition.phoneCollision.length;

  if (partition.conflicts.length > 0) {
    const collisionPersisted = apply
      ? await persistConflicts(id, partition.conflicts)
      : { created: 0, existing: 0 };
    report.conflicts.total += partition.conflicts.length;
    report.conflicts.created += collisionPersisted.created;
    for (const conflict of partition.conflicts) {
      report.conflicts.byType[conflict.type] = (report.conflicts.byType[conflict.type] || 0) + 1;
    }
    logger.warn(
      `${partition.phoneCollision.length} legacy account(s) have a phone that already belongs to a different MongoDB user. Neither user is modified.`,
    );
  }

  // STEP 9 + 10 + 11: load (dry run reports only; --apply writes).
  report.load = await loadUsers(partition.insertable, { runId: id, dryRun });

  // Existing users are never overwritten by this migration, so updates are
  // always zero; the field exists so the report states that explicitly.
  report.counts.wouldUpdate = 0;

  if (dryRun) {
    report.counts.wouldInsert = report.load.inserted;
  } else {
    report.counts.inserted = report.load.inserted;
  }

  report.counts.errors = report.load.failed.length;
  report.counts.skipped =
    report.counts.duplicatePhoneUsers -
    report.counts.admittedByResolution +
    report.counts.invalidPhone +
    report.counts.missingPhone +
    report.counts.alreadyMigrated +
    report.counts.phoneCollision;

  report.conflicts.pending = await MigrationConflict.countDocuments({
    status: CONFLICT_STATUS.PENDING,
  });

  finishReport(report);
  const file = await writeReport(report);
  printSummary(report);
  logger.info(`Report written to ${file}`);

  return { report, aborted: false };
};

const isEntryPoint = process.argv[1] && process.argv[1].endsWith('migrate-users.js');

if (isEntryPoint) {
  const args = parseArgs(process.argv.slice(2));

  Promise.resolve()
    .then(() => assertMigrationEnv())
    .then(() => logger.info(describeTargets()))
    .then(() => mongoose.connect(process.env.MONGODB_URI))
    .then(() => (isProductionMode() ? assertProductionConnection() : null))
    // createIndexes never drops an index; a dry run creates nothing.
    .then(() => (args.apply ? Promise.all([User.createIndexes(), MigrationConflict.createIndexes()]) : null))
    .then(async () => {
      if (args.allowlist && args.eligible) throw new Error('Pass --eligible or --allowlist=<csv>, not both');
      if (!args.eligible && !args.allowlist) return runMigration(args);
      const manifest = args.allowlist ? await loadAllowlist(args.allowlist) : await buildEligibilityManifest();
      logger.info(`Eligible-user manifest: ${manifest.users} users, fingerprint ${manifest.fingerprint}`);
      if (args.manifestFingerprint && args.manifestFingerprint !== manifest.fingerprint) {
        throw new Error(`Eligible-user manifest changed: expected ${args.manifestFingerprint}, source now gives ${manifest.fingerprint}`);
      }
      return runMigration({ ...args, eligibleUserIds: new Set(manifest.userIds), manifestFingerprint: args.manifestFingerprint ?? (isProductionMode() ? null : manifest.fingerprint) });
    })
    .catch((error) => {
      logger.error(`Migration failed: ${error.message}`);
      logger.debug(error.stack);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closePool().catch(() => {});
      await mongoose.connection.close().catch(() => {});
    });
}

export default runMigration;
