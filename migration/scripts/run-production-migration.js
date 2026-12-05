/**
 * Orchestrated legacy -> MongoDB migration, in the approved order, reusing the
 * existing stage scripts unchanged (each is spawned as its own process with
 * the same environment, so every script's own guards run as before).
 *
 *   # dry run of every stage (default; nothing is written anywhere)
 *   node migration/scripts/run-production-migration.js
 *
 *   # approved production run (all four are required)
 *   MIGRATION_TARGET=production ... node migration/scripts/run-production-migration.js \
 *     --apply --confirm-production=<host>/<db> --manifest-fingerprint=<sha256>
 *
 *   --stages=a,b,c     run only these stages (names below)
 *   --from-stage=name  start at this stage (resume after a stopped run)
 *   --resume           allow --apply on a target that already holds data
 *                      (stages are idempotent; without it a non-empty target
 *                      stops the run before any write)
 *
 * Stops at the first stage that fails. Writes a run log to
 * migration/reports/runs/production-run-<id>.json.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import mongoose from 'mongoose';

import { closePool } from '../config/mariadb.js';
import { assertMigrationEnv } from '../config/migration.env.js';
import { assertProductionConnection, describeTargets, isProductionMode } from '../config/production-target.js';
import { buildEligibilityManifest } from '../extractors/eligibility.extractor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNS_DIR = path.join(__dirname, '..', 'reports', 'runs');
const script = (name) => path.join(__dirname, name);

/**
 * The approved order (production migration plan, 2026-12-02). History tables
 * are out of scope this round. `fp` = pass the manifest fingerprint.
 */
export const STAGES = [
  { name: 'verify', inline: true },
  { name: 'manifest', inline: true },
  { name: 'duplicate-phones', file: 'report-duplicate-phones.js', readOnly: true },
  { name: 'users', file: 'migrate-users.js', args: ['--eligible'], fp: true },
  { name: 'user-emails', file: 'backfill-user-email.js' },
  { name: 'email-verified', file: 'backfill-email-verified.js' },
  { name: 'fitness-profiles', file: 'backfill-fitness-profile.js' },
  { name: 'packages', file: 'migrate-gogetfit-plans.js' },
  { name: 'coupons', file: 'migrate-coupons.js' },
  { name: 'enrollments', file: 'migrate-enrolled-clients.js', args: ['--eligible'], fp: true },
  { name: 'link-coaches', file: 'link-legacy-coaches.js' },
  { name: 'foods', file: 'migrate-foods.js' },
  { name: 'food-images', file: 'migrate-food-images.js' },
  { name: 'free-diet-plans', file: 'migrate-free-diet-plans.js' },
  { name: 'workouts', file: 'migrate-workouts.js' },
  { name: 'workout-media', file: 'migrate-workout-media.js', args: ['--all'] },
  { name: 'diet-plans', file: 'migrate-diet-plans.js' },
  { name: 'workout-plans', workoutPlans: true },
  { name: 'faqs', file: 'migrate-faqs.js' },
  { name: 'quotes', file: 'migrate-quotes.js' },
  { name: 'reconcile', file: 'reconcile-production.js', readOnly: true, fp: true },
];

export const parseArgs = (argv) => {
  const value = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
  const stages = value('stages')?.split(',').map((s) => s.trim()).filter(Boolean) ?? null;
  const fromStage = value('from-stage');
  const known = new Set(STAGES.map((s) => s.name));
  for (const s of [...(stages ?? []), ...(fromStage ? [fromStage] : [])]) {
    if (!known.has(s)) throw new Error(`Unknown stage "${s}". Stages: ${[...known].join(', ')}`);
  }
  return {
    apply: argv.includes('--apply'),
    confirm: value('confirm-production'),
    fingerprint: value('manifest-fingerprint'),
    resume: argv.includes('--resume'),
    stages,
    fromStage,
  };
};

export const selectStages = ({ stages, fromStage }) => {
  let list = STAGES;
  if (fromStage) list = list.slice(list.findIndex((s) => s.name === fromStage));
  if (stages) list = list.filter((s) => stages.includes(s.name));
  return list;
};

const latestFile = async (prefix, suffix) => {
  const files = (await fs.readdir(RUNS_DIR)).filter((f) => f.startsWith(prefix) && f.endsWith(suffix)).sort();
  return files.length ? path.join(RUNS_DIR, files[files.length - 1]) : null;
};

const run = (file, args) => {
  const started = Date.now();
  const result = spawnSync(process.execPath, [script(file), ...args], { stdio: 'inherit', env: process.env });
  return { file, args: args.filter((a) => !a.startsWith('--confirm-production=')), exitCode: result.status, ms: Date.now() - started };
};

const verifyTargets = async ({ apply, resume }) => {
  const db = mongoose.connection.db;
  const collections = await db.listCollections().toArray();
  const counts = {};
  for (const c of collections) counts[c.name] = await db.collection(c.name).estimatedDocumentCount();
  const nonEmpty = Object.entries(counts).filter(([, n]) => n > 0);
  console.log(`Target ${db.databaseName}: ${collections.length} collection(s); non-empty: ${nonEmpty.map(([k, n]) => `${k}=${n}`).join(', ') || 'none'}`);
  if (apply && nonEmpty.length > 0 && !resume) {
    throw new Error('Target already holds data; stopping before any write. Review it, then re-run with --resume to continue an earlier run.');
  }
  return { database: db.databaseName, counts };
};

export const runProductionMigration = async (argv = process.argv.slice(2)) => {
  const options = parseArgs(argv);
  if (options.apply) {
    if (!isProductionMode()) throw new Error('--apply from the orchestrator is for production mode only (MIGRATION_TARGET=production)');
    if (!options.fingerprint) throw new Error('--apply requires --manifest-fingerprint=<the reviewed manifest fingerprint>');
  }
  assertMigrationEnv(); // includes --confirm-production for --apply in production mode
  const runId = `production-run-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const log = { runId, mode: options.apply ? 'APPLY' : 'DRY RUN', targets: describeTargets(), startedAt: new Date().toISOString(), stages: [] };
  console.log(`${runId} ${log.mode}\n${log.targets}`);

  const writeFlags = options.apply ? ['--apply', `--confirm-production=${options.confirm}`] : [];
  let manifestFingerprint = options.fingerprint;

  try {
    for (const stage of selectStages(options)) {
      console.log(`\n========== stage: ${stage.name} ==========`);
      if (stage.name === 'verify') {
        await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
        if (isProductionMode()) assertProductionConnection();
        log.stages.push({ name: stage.name, ...(await verifyTargets(options)), exitCode: 0 });
        await mongoose.disconnect();
        continue;
      }
      if (stage.name === 'manifest') {
        const manifest = await buildEligibilityManifest();
        const file = path.join(RUNS_DIR, `eligibility-manifest-${manifest.fingerprint.slice(0, 12)}.json`);
        await fs.mkdir(RUNS_DIR, { recursive: true });
        await fs.writeFile(file, JSON.stringify(manifest, null, 2));
        console.log(`manifest: ${manifest.users} users, ${manifest.qualifying.enrollments} qualifying enrollments, ${manifest.allEnrollmentsOfEligibleUsers} total; fingerprint ${manifest.fingerprint}\n  -> ${file}`);
        if (options.fingerprint && options.fingerprint !== manifest.fingerprint) {
          throw new Error(`Manifest fingerprint changed: approved ${options.fingerprint}, source now ${manifest.fingerprint}`);
        }
        manifestFingerprint = manifestFingerprint ?? manifest.fingerprint;
        log.stages.push({ name: stage.name, file, users: manifest.users, fingerprint: manifest.fingerprint, exitCode: 0 });
        continue;
      }
      const fpFlag = stage.fp && manifestFingerprint ? [`--manifest-fingerprint=${manifestFingerprint}`] : [];
      if (stage.workoutPlans) {
        const source = isProductionMode() ? 'production' : 'staging';
        const dry = run('migrate-workout-plans.js', [`--source=${source}`]);
        log.stages.push({ name: 'workout-plans:dry-run', ...dry });
        if (dry.exitCode !== 0 && options.apply) throw new Error('workout-plans dry run failed');
        if (options.apply) {
          const report = await latestFile('workout-plans-dry-run-', '.json');
          const applied = run('apply-workout-plans.js', [`--source=${source}`, `--from-report=${report}`, `--confirm-production=${options.confirm}`]);
          log.stages.push({ name: 'workout-plans:apply', ...applied });
          if (applied.exitCode !== 0) throw new Error('workout-plans apply failed');
        }
        continue;
      }
      const args = [...(stage.args ?? []), ...fpFlag, ...(stage.readOnly ? [] : writeFlags)];
      const result = run(stage.file, args);
      log.stages.push({ name: stage.name, ...result });
      if (result.exitCode !== 0) {
        // An apply stops at the first failure. A dry run writes nothing, so it
        // records the failure and goes on, giving a report for every stage.
        if (options.apply) throw new Error(`stage ${stage.name} failed (exit ${result.exitCode})`);
        console.error(`[dry run] stage ${stage.name} failed (exit ${result.exitCode}); continuing`);
      }
    }
    const failed = log.stages.filter((s) => s.exitCode !== 0).map((s) => s.name);
    log.result = failed.length ? `completed with failed stage(s): ${failed.join(', ')}` : 'completed';
  } catch (error) {
    log.result = 'stopped';
    log.error = error.message;
    console.error(`\nSTOPPED: ${error.message}`);
    process.exitCode = 1;
  } finally {
    log.finishedAt = new Date().toISOString();
    await fs.mkdir(RUNS_DIR, { recursive: true });
    const file = path.join(RUNS_DIR, `${runId}.json`);
    await fs.writeFile(file, JSON.stringify(log, null, 2));
    console.log(`\nRun log: ${file}`);
  }
  return log;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runProductionMigration()
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closePool().catch(() => {});
      await mongoose.disconnect().catch(() => {});
    });
}
