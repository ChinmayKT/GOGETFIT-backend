/**
 * One-off: provision the approved coaches in a target from their staging
 * Coach profiles, through the EXISTING createCoach service (the same
 * transaction the admin portal uses: Coach profile + "coach" role + monthly
 * capacity, all or nothing). Owner-approved mapping, 2026-12-02.
 *
 *   MIGRATION_STAGING_MONGODB_URI=<staging uri> node migration/scripts/provision-coaches-from-staging.js
 *   ... --apply --confirm-production=<host>/<db>        (production write)
 *
 * Dry run by default. For each mapping it verifies, before anything is written:
 *   - the staging Coach exists and belongs to the staging user with the same
 *     legacy user id and email;
 *   - exactly one target user has that legacy user id, and the email matches;
 *   - no other target user holds the same email (case-insensitive);
 *   - the target user has no Coach yet - an existing coach is never touched.
 * Copied: level, specialization, description, languages, facebook, instagram,
 * linkedin, transformations, monthlySlots, status. NOT copied: profile/cover
 * pictures and certifications (staging media are emulator-local URLs),
 * availableSlots (computed at runtime from monthly capacity), and nothing from
 * the user's auth/sessions/OTP. Staging is only read.
 */
import mongoose from 'mongoose';

import logger from '../../src/config/logger.js';
import Coach from '../../src/models/coach.model.js';
import CoachMonthlyCapacity from '../../src/models/coach-monthly-capacity.model.js';
import User from '../../src/models/user.model.js';
import { createCoach } from '../../src/services/coach.service.js';
import { assertMigrationEnv, migrationEnv } from '../config/migration.env.js';
import { assertProductionConnection, describeTargets, isProductionMode, parseMongoUri } from '../config/production-target.js';
import { writeReport } from '../reports/migration-report.js';

/** Owner-approved mapping: legacy m_coach id -> coach's legacy user -> staging Coach. */
export const COACH_MAPPING = Object.freeze([
  { legacyCoachId: 13, legacyUserId: 187, stagingCoachId: '6abb74cf1c2ad66e376459df', email: 'prajwal@gogetfitonline.com', name: 'Prajwal A T' },
  { legacyCoachId: 19, legacyUserId: 8853, stagingCoachId: '6abb88f46997fe9a3dcf3a37', email: 'Siri.shankar.1970@gmail.com', name: 'Siri Shankar C' },
  { legacyCoachId: 20, legacyUserId: 2588, stagingCoachId: '6abb88856997fe9a3dcf3a36', email: 'jyoti2409@gmail.com', name: 'Jyoti Singh' },
]);

const COPIED_PROFILE_FIELDS = ['level', 'specialization', 'description', 'languages', 'facebook', 'instagram', 'linkedin', 'transformations', 'monthlySlots'];
const sameEmail = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The createCoach input from a staging Coach document: allowed fields only. */
export const pickCoachInput = (stagingCoach) => ({
  profile: Object.fromEntries(
    COPIED_PROFILE_FIELDS.filter((k) => stagingCoach.profile?.[k] !== undefined).map((k) => [k, stagingCoach.profile[k]]),
  ),
  status: stagingCoach.status === 'inactive' ? 'inactive' : 'active',
});

export const planCoaches = async ({ staging, mapping = COACH_MAPPING, source = migrationEnv.source }) => {
  const plan = [];
  for (const m of mapping) {
    const problems = [];
    const sc = await staging.collection('coaches').findOne({ _id: new mongoose.Types.ObjectId(m.stagingCoachId) });
    const su = sc ? await staging.collection('users').findOne({ _id: sc.userId }, { projection: { legacy: 1, 'profile.email': 1 } }) : null;
    if (!sc) problems.push('staging coach not found');
    else if (!su || su.legacy?.userId !== m.legacyUserId || !sameEmail(su.profile?.email, m.email)) problems.push('staging coach user does not match the mapping');

    const targets = await User.find({ 'legacy.source': source, 'legacy.userId': m.legacyUserId }, { _id: 1, 'profile.email': 1, roles: 1 }).lean();
    const target = targets[0] ?? null;
    if (targets.length !== 1) problems.push(`target users with legacy id ${m.legacyUserId}: ${targets.length} (expected 1)`);
    else if (!sameEmail(target.profile?.email, m.email)) problems.push('target user email does not match');
    const sameEmailUsers = await User.countDocuments({ 'profile.email': { $regex: `^${escapeRegex(m.email.trim())}$`, $options: 'i' } });
    if (target && sameEmailUsers !== 1) problems.push(`${sameEmailUsers} target users share this email (expected 1)`);
    const existingCoach = target ? await Coach.findOne({ userId: target._id }, { _id: 1 }).lean() : null;

    plan.push({
      ...m,
      stagingUserId: su?._id ? String(su._id) : null,
      targetUserId: target ? String(target._id) : null,
      targetRoles: target?.roles ?? [],
      existingCoachId: existingCoach ? String(existingCoach._id) : null,
      input: sc ? pickCoachInput(sc) : null,
      action: problems.length ? 'blocked' : existingCoach ? 'skip (coach exists, not touched)' : 'create',
      problems,
    });
  }
  return plan;
};

export const runCoachProvisioning = async ({ apply = false, staging }) => {
  const runId = `provision-coaches-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const plan = await planCoaches({ staging });
  const admin = await User.findOne({ roles: 'admin', 'profile.email': { $regex: `^${escapeRegex(process.env.MIGRATION_OWNER_ADMIN_EMAIL || 'prajwal@gogetfitonline.com')}$`, $options: 'i' } }, { _id: 1 }).lean();
  for (const p of plan) {
    logger.info(`legacy coach ${p.legacyCoachId} (${p.name}) -> legacy user ${p.legacyUserId} -> staging coach ${p.stagingCoachId} -> target user ${p.targetUserId ?? '-'} : ${p.action}${p.problems.length ? ` [${p.problems.join('; ')}]` : ''}`);
  }
  const blocked = plan.filter((p) => p.action === 'blocked');
  const created = [];
  if (apply) {
    if (blocked.length) throw new Error(`Refusing to provision: ${blocked.length} mapping(s) blocked`);
    await Promise.all([Coach.createIndexes(), CoachMonthlyCapacity.createIndexes()]);
    for (const p of plan.filter((x) => x.action === 'create')) {
      const coach = await createCoach({ userId: p.targetUserId, ...p.input }, admin?._id ?? null);
      created.push({ legacyCoachId: p.legacyCoachId, coachId: String(coach?.id ?? coach?._id) });
    }
  }
  const report = { runId, dryRun: !apply, targets: describeTargets(), adminFound: Boolean(admin), plan, created };
  const file = await writeReport(report);
  logger.info(`${apply ? 'APPLIED' : 'DRY RUN'}: ${plan.filter((p) => p.action === 'create').length} to create, ${blocked.length} blocked, ${created.length} created. Report: ${file}`);
  if (blocked.length) process.exitCode = 1;
  return report;
};

const isEntryPoint = process.argv[1] && process.argv[1].endsWith('provision-coaches-from-staging.js');
if (isEntryPoint) {
  let staging;
  Promise.resolve()
    .then(() => assertMigrationEnv({ requireMysql: false }))
    .then(async () => {
      const stagingUri = process.env.MIGRATION_STAGING_MONGODB_URI;
      if (!stagingUri) throw new Error('MIGRATION_STAGING_MONGODB_URI is required (read-only source of the coach profiles)');
      const { host } = parseMongoUri(stagingUri);
      if (!host.includes(process.env.MIGRATION_DEV_MONGO_HOST || 'gogetfit-dev.')) throw new Error(`staging URI host ${host} is not the staging cluster`);
      if (host === parseMongoUri(process.env.MONGODB_URI).host) throw new Error('staging and target are the same cluster');
      logger.info(describeTargets());
      staging = await mongoose.createConnection(stagingUri, { autoIndex: false, autoCreate: false, readPreference: 'secondaryPreferred' }).asPromise();
      await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
      if (isProductionMode()) assertProductionConnection();
      return runCoachProvisioning({ apply: process.argv.includes('--apply'), staging: staging.db });
    })
    .catch((error) => {
      logger.error(`Coach provisioning failed: ${error.message}`);
      process.exitCode = 1;
    })
    .finally(async () => {
      await staging?.close().catch(() => {});
      await mongoose.connection.close().catch(() => {});
    });
}
