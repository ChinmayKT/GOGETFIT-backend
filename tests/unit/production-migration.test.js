import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assertCliFlags,
  assertNotProductionTarget,
  assertProductionMediaStorage,
  assertProductionTarget,
  assertProductionWriteConfirmed,
  parseMongoUri,
} from '../../migration/config/production-target.js';
import { migrationEnv } from '../../migration/config/migration.env.js';
import {
  ELIGIBILITY_DEFAULTS,
  assertWindow,
  eligibleUserIdsSql,
  fingerprintIds,
} from '../../migration/extractors/eligibility.extractor.js';
import { scopeToEligible } from '../../migration/scripts/migrate-users.js';
import { recommendGroup } from '../../migration/scripts/report-duplicate-phones.js';
import { rerunProtection } from '../../migration/loaders/enrolled-client.loader.js';
import { assertSource } from '../../migration/scripts/migrate-workout-plans.js';
import { dietDocumentsFingerprint, verifiedDryRunReasons } from '../../migration/scripts/migrate-diet-plans.js';
import { parseArgs as parseOrchestratorArgs, selectStages, STAGES } from '../../migration/scripts/run-production-migration.js';

const PROD_URI = 'mongodb+srv://u:p@gogetfit-prod.example.mongodb.net/gogetfit?retryWrites=true';
const prodEnv = (overrides = {}) => ({
  MIGRATION_TARGET: 'production',
  NODE_ENV: 'production',
  MONGODB_URI: PROD_URI,
  MIGRATION_EXPECT_TARGET_HOST: 'gogetfit-prod.example.mongodb.net',
  MIGRATION_EXPECT_TARGET_DATABASE: 'gogetfit',
  MIGRATION_EXPECT_SOURCE_HOST: 'legacy.example',
  MIGRATION_EXPECT_SOURCE_DATABASE: 'gogetfit',
  ...overrides,
});

const withSource = (fn, { host = 'legacy.example', database = 'gogetfit', allow = true } = {}) => {
  const saved = { mysql: { ...migrationEnv.mysql }, allow: migrationEnv.allowProduction };
  migrationEnv.mysql.host = host;
  migrationEnv.mysql.database = database;
  migrationEnv.allowProduction = allow;
  try { return fn(); } finally {
    Object.assign(migrationEnv.mysql, saved.mysql);
    migrationEnv.allowProduction = saved.allow;
  }
};

// ── command line ──

test('--dry-run together with --apply is refused in every mode', () => {
  assert.throws(() => assertCliFlags(['--apply', '--dry-run'], {}), /both --apply and --dry-run/);
  assert.throws(() => assertCliFlags(['--dry-run', '--apply'], prodEnv()), /both --apply and --dry-run/);
});

test('a production --apply must name the exact target', () => {
  assert.throws(() => assertCliFlags(['--apply'], prodEnv()), /confirm-production=gogetfit-prod.example.mongodb.net\/gogetfit/);
  assert.throws(() => assertCliFlags(['--apply', '--confirm-production=other/gogetfit'], prodEnv()), /Refusing production write/);
  assert.deepEqual(assertCliFlags(['--apply', '--confirm-production=gogetfit-prod.example.mongodb.net/gogetfit'], prodEnv()), { apply: true });
  assert.deepEqual(assertCliFlags([], prodEnv()), { apply: false }, 'a production dry run needs no confirmation');
});

test('scripts that write without --apply also need the production confirmation', () => {
  assert.throws(() => assertProductionWriteConfirmed([], prodEnv()), /confirm-production/);
  assert.doesNotThrow(() => assertProductionWriteConfirmed(['--confirm-production=gogetfit-prod.example.mongodb.net/gogetfit'], prodEnv()));
  assert.doesNotThrow(() => assertProductionWriteConfirmed([], {}), 'outside production mode nothing changes');
});

// ── production target guard ──

test('parseMongoUri reads the cluster and database, never credentials', () => {
  assert.deepEqual(parseMongoUri(PROD_URI), { host: 'gogetfit-prod.example.mongodb.net', database: 'gogetfit' });
  assert.deepEqual(parseMongoUri('mongodb://localhost:27017'), { host: 'localhost:27017', database: '' });
});

test('a correct production configuration passes', () => {
  withSource(() => {
    const result = assertProductionTarget({}, prodEnv(), { timezone: 'Asia/Kolkata' });
    assert.equal(result.target.host, 'gogetfit-prod.example.mongodb.net');
  });
});

test('production mode refuses a wrong NODE_ENV, timezone, target, source or flag', () => {
  withSource(() => {
    const tz = { timezone: 'Asia/Kolkata' };
    assert.throws(() => assertProductionTarget({}, prodEnv({ NODE_ENV: 'development' }), tz), /NODE_ENV/);
    assert.throws(() => assertProductionTarget({}, prodEnv(), { timezone: 'UTC' }), /timezone/);
    assert.throws(() => assertProductionTarget({}, prodEnv({ MIGRATION_EXPECT_TARGET_HOST: 'other.mongodb.net' }), tz), /cluster/);
    assert.throws(() => assertProductionTarget({}, prodEnv({ MONGODB_URI: 'mongodb+srv://u:p@gogetfit-prod.example.mongodb.net/' }), tz), /names no database/);
    assert.throws(() => assertProductionTarget({}, prodEnv({
      MONGODB_URI: 'mongodb+srv://u:p@gogetfit-dev.x.mongodb.net/gogetfit',
      MIGRATION_EXPECT_TARGET_HOST: 'gogetfit-dev.x.mongodb.net',
    }), tz), /development cluster/);
    assert.throws(() => assertProductionTarget({}, prodEnv({ MIGRATION_EXPECT_SOURCE_DATABASE: 'staging-ggf' }), tz), /does not match/);
  });
  withSource(() => assert.throws(
    () => assertProductionTarget({}, prodEnv(), { timezone: 'Asia/Kolkata' }),
    /MIGRATION_ALLOW_PRODUCTION/,
  ), { allow: false });
});

test('outside production mode, a production target is refused', () => {
  assert.throws(() => assertNotProductionTarget({ MONGODB_URI: PROD_URI, NODE_ENV: 'development' }), /MIGRATION_TARGET=production is not set/);
  assert.throws(() => assertNotProductionTarget({ MONGODB_URI: 'mongodb://localhost/x', NODE_ENV: 'production' }), /is production/);
  assert.doesNotThrow(() => assertNotProductionTarget({ MONGODB_URI: 'mongodb://localhost/gogetfit_test', NODE_ENV: 'test' }));
});

test('production media needs a public https URL on the production host; dry runs only warn', () => {
  const env = prodEnv({ STORAGE_DRIVER: 'local', STORAGE_PUBLIC_BASE_URL: 'http://10.0.2.2:3000' });
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.ok(assertProductionMediaStorage(env, []).length >= 2, 'dry run reports the blockers');
  } finally { console.warn = warn; }
  assert.throws(() => assertProductionMediaStorage(env, ['--apply']), /not https/);
  const ok = prodEnv({ STORAGE_DRIVER: 'local', STORAGE_PUBLIC_BASE_URL: 'https://api.example.com', MIGRATION_MEDIA_ON_PRODUCTION_HOST: 'true' });
  assert.deepEqual(assertProductionMediaStorage(ok, ['--apply']), []);
});

// ── eligibility ──

test('the eligibility window is 1 Jan to 1 Dec 2026 inclusive, as a half-open range', () => {
  assert.equal(ELIGIBILITY_DEFAULTS.from, '2026-01-01 00:00:00');
  assert.equal(ELIGIBILITY_DEFAULTS.toExclusive, '2026-12-02 00:00:00');
  // A payment late on 1 December is inside; midnight of 2 December is not.
  assert.ok('2026-12-01 23:59:59' < ELIGIBILITY_DEFAULTS.toExclusive);
  assert.ok(!('2026-12-02 00:00:00' < ELIGIBILITY_DEFAULTS.toExclusive));
  assert.throws(() => assertWindow({ from: '2026-12-02', toExclusive: '2026-01-01' }), /empty/);
  assert.throws(() => assertWindow({ from: "2026-01-01' OR 1=1", toExclusive: '2026-12-02' }), /must be/);
});

test('the eligibility SQL requires an exact Success payment, a live enrollment and a live user', () => {
  const sql = eligibleUserIdsSql();
  assert.match(sql, /BINARY p\.status = 'Success'/);
  assert.match(sql, /e\.delete_flg = '0'/);
  assert.match(sql, /JOIN `m_user` u ON u\.user_id = e\.user_id/);
  assert.match(sql, /p\.transaction_id = e\.transaction_id/);
  assert.match(sql, /p\.payment_date >= \?\s+AND p\.payment_date < \?/, 'bounds are bound parameters');
});

test('the manifest fingerprint is order-independent and changes with the set', () => {
  assert.equal(fingerprintIds([3, 1, 2]), fingerprintIds([1, 2, 3]));
  assert.notEqual(fingerprintIds([1, 2, 3]), fingerprintIds([1, 2, 4]));
});

// ── user scoping ──

const member = (legacyUserId) => ({ legacyUserId });

test('scoping keeps conflicts that involve an eligible user, even with non-eligible accounts', () => {
  const detected = {
    migratable: [member(1), member(2), member(9)],
    conflicts: [
      { type: 'DUPLICATE_LEGACY_PHONE', legacyUserIds: [3, 4] }, // 3 eligible, 4 not
      { type: 'DUPLICATE_LEGACY_PHONE', legacyUserIds: [7, 8] }, // neither eligible
      { type: 'INVALID_LEGACY_PHONE', legacyUserIds: [5] },
    ],
    duplicateGroups: [
      { phone: 'a', members: [member(3), member(4)] },
      { phone: 'b', members: [member(7), member(8)] },
    ],
  };
  const scoped = scopeToEligible(detected, new Set([1, 2, 3, 5]));
  assert.deepEqual(scoped.migratable.map((m) => m.legacyUserId), [1, 2]);
  assert.deepEqual(scoped.conflicts.map((c) => c.legacyUserIds), [[3, 4], [5]]);
  assert.deepEqual(scoped.duplicateGroups.map((g) => g.phone), ['a']);
});

// ── duplicate-phone recommendation ──

const account = (userId, counts = {}, extra = {}) => ({
  userId,
  eligible: false,
  firstName: 'Asha',
  counts: { enrollments: 0, payments: 0, dietPlans: 0, workoutPlans: 0, progressUpdates: 0, questionnaires: 0, foodLogs: 0, ...counts },
  ...extra,
});

test('one account with all the history and empty siblings is proposed, never decided', () => {
  const r = recommendGroup([
    account(10, { enrollments: 2, payments: 2, foodLogs: 300 }, { eligible: true }),
    account(11),
  ]);
  assert.equal(r.recommendation, 'PROPOSE_KEEP');
  assert.equal(r.proposedUserId, 10);
});

test('history spread over two accounts goes to review', () => {
  const r = recommendGroup([
    account(10, { enrollments: 1 }, { eligible: true }),
    account(11, { progressUpdates: 5 }),
  ]);
  assert.equal(r.recommendation, 'REVIEW');
  assert.match(r.reasons.join(' '), /spread over 2/);
});

test('two eligible accounts, or an eligible account without the history, go to review', () => {
  assert.equal(recommendGroup([
    account(10, { enrollments: 1 }, { eligible: true }),
    account(11, { enrollments: 1 }, { eligible: true }),
  ]).recommendation, 'REVIEW');
  assert.equal(recommendGroup([
    account(10, {}, { eligible: true }),
    account(11, { enrollments: 3 }),
  ]).recommendation, 'REVIEW');
});

test('payment count or registration order alone never decides', () => {
  // The newer account paid more, but both carry history: review.
  const r = recommendGroup([
    account(10, { foodLogs: 900, questionnaires: 2 }),
    account(11, { enrollments: 1, payments: 3 }, { eligible: true }),
  ]);
  assert.equal(r.recommendation, 'REVIEW');
});

// ── enrollment re-run protection ──

test('rerunProtection protects app actions and refuses regressions', () => {
  assert.match(rerunProtection({ startedAt: new Date() }, {}), /started in the app/);
  assert.match(rerunProtection({ stoppedAt: new Date() }, {}), /stopped in the app/);
  assert.match(rerunProtection({ updatedBy: 'x' }, {}), /edited in the app/);
  assert.match(rerunProtection(
    { updatedAt: new Date('2026-12-02T12:00:00Z'), migration: { migratedAt: new Date('2026-12-02T10:00:00Z') } },
    {},
  ), /after migration/);
  assert.match(rerunProtection({ hasStarted: true }, { hasStarted: false }), /un-start/);
  assert.match(rerunProtection({ startDate: new Date() }, { startDate: null, hasStarted: false }), /clear plan dates/);
  assert.equal(rerunProtection(
    { hasStarted: true, startDate: new Date(), endDate: new Date(), updatedAt: new Date('2026-12-02T10:00:00Z'), migration: { migratedAt: new Date('2026-12-02T10:00:00Z') } },
    { hasStarted: true, startDate: new Date(), endDate: new Date() },
  ), null, 'an untouched document may take a legacy correction');
});

// ── workout plan source ──

test('workout plans read production only in production mode, and staging never there', () => {
  assert.throws(() => assertSource('production', 'gogetfit', {}), /requires MIGRATION_TARGET=production/);
  assert.throws(() => assertSource('staging', 'staging-ggf', { MIGRATION_TARGET: 'production' }), /must read --source=production/);
  assert.doesNotThrow(() => assertSource('production', 'gogetfit', { MIGRATION_TARGET: 'production' }));
  assert.doesNotThrow(() => assertSource('staging', 'staging-ggf', {}));
});

// ── orchestrator ──

test('the orchestrator runs the approved order and validates stage names', () => {
  const names = STAGES.map((s) => s.name);
  assert.ok(names.indexOf('users') < names.indexOf('enrollments'));
  assert.ok(names.indexOf('packages') < names.indexOf('enrollments'));
  assert.ok(names.indexOf('enrollments') < names.indexOf('link-coaches'));
  assert.ok(names.indexOf('foods') < names.indexOf('diet-plans'));
  assert.ok(names.indexOf('workouts') < names.indexOf('workout-plans'));
  assert.equal(names[names.length - 1], 'reconcile');
  assert.throws(() => parseOrchestratorArgs(['--stages=users,nope']), /Unknown stage/);
  assert.deepEqual(selectStages(parseOrchestratorArgs(['--from-stage=faqs'])).map((s) => s.name), ['faqs', 'quotes', 'reconcile']);
});

// ── resolve-conflict guard and batch allowlist (2026-12-02) ──

const withEnv = async (vars, fn) => {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};

test('resolve-conflict: a production decision needs production mode and the exact confirmation', async () => {
  const { assertResolveTarget } = await import('../../migration/scripts/resolve-conflict.js');
  const prod = { ...prodEnv(), TZ: 'Asia/Kolkata' };
  await withEnv(prod, () => {
    assert.throws(() => assertResolveTarget('keep-one', ['abc', '13256', '--by', 'owner']), /confirm-production/);
    assert.doesNotThrow(() => assertResolveTarget('keep-one', ['abc', '13256', '--by', 'owner', '--confirm-production=gogetfit-prod.example.mongodb.net/gogetfit']));
    assert.doesNotThrow(() => assertResolveTarget('list', []), 'reading needs no confirmation');
  });
  await withEnv({ ...prod, MIGRATION_TARGET: undefined }, () => {
    assert.throws(() => assertResolveTarget('list', []), /MIGRATION_TARGET=production is not set/);
  });
  await withEnv({ ...prod, MIGRATION_EXPECT_TARGET_HOST: 'other.mongodb.net' }, () => {
    assert.throws(() => assertResolveTarget('list', []), /cluster/);
  });
});

test('a batch allowlist is the distinct Legacy User IDs of the CSV, fingerprinted', async () => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { loadAllowlist } = await import('../../migration/extractors/eligibility.extractor.js');
  const file = path.join(os.tmpdir(), `allowlist-${process.pid}.csv`);
  await fs.writeFile(file, 'Legacy User ID,Customer Name\n13256,a\n9949,b\n13256,a again\n');
  try {
    const list = await loadAllowlist(file, { requireEligible: false });
    assert.deepEqual(list.userIds, [9949, 13256]);
    assert.equal(list.fingerprint, fingerprintIds([13256, 9949]));
    await fs.writeFile(file, 'User,Name\n1,a\n');
    await assert.rejects(loadAllowlist(file, { requireEligible: false }), /no "Legacy User ID" column/);
  } finally { await fs.rm(file, { force: true }); }
});

test('coach provisioning copies only the approved profile fields', async () => {
  const { pickCoachInput, COACH_MAPPING } = await import('../../migration/scripts/provision-coaches-from-staging.js');
  const input = pickCoachInput({
    status: 'active',
    profile: {
      level: 'LEVEL 1', specialization: 's', description: 'd', languages: ['English'], facebook: 'f', instagram: 'i', linkedin: 'l',
      transformations: 123, monthlySlots: 50, availableSlots: 10,
      profilePicture: { url: 'http://10.0.2.2:3000/x.png', storageKey: 'k' }, coverPicture: { url: 'http://10.0.2.2:3000/y.png', storageKey: 'k' },
    },
    certifications: [{ name: 'c' }],
    passwordHash: 'never',
  });
  assert.deepEqual(Object.keys(input.profile).sort(), ['description', 'facebook', 'instagram', 'languages', 'level', 'linkedin', 'monthlySlots', 'specialization', 'transformations']);
  assert.equal(input.status, 'active');
  assert.equal(input.certifications, undefined);
  assert.deepEqual(COACH_MAPPING.map((m) => [m.legacyCoachId, m.legacyUserId]), [[13, 187], [19, 8853], [20, 2588]]);
});

test('diet --verified-by: a passing, fresh dry run with identical documents stands in for the replay; anything else refuses', () => {
  const doc = (runId, migratedAt) => ({ planId: 'gogetfit:1', clientId: '6b0f34918517d0b74c23bebe', meals: [{ mealId: 1, foods: [{ qty: 2 }] }], migration: { runId, migratedAt, version: 1 } });
  const dryDocs = JSON.parse(JSON.stringify([doc('dry-1', null)]));
  const applyDocs = [doc('apply-1', new Date('2026-12-02T10:00:00Z'))];
  const fingerprint = dietDocumentsFingerprint(applyDocs);
  assert.equal(dietDocumentsFingerprint(dryDocs), fingerprint, 'only runId / migratedAt are ignored');

  const target = { host: 'gogetfit-prod.as3h46k.mongodb.net', database: 'gogetfit' };
  const now = new Date('2026-12-02T12:00:00Z');
  const report = { dryRun: true, ready: true, target, documents: dryDocs, replay: { mismatches: [] }, finishedAt: '2026-12-02T08:00:00Z' };
  assert.deepEqual(verifiedDryRunReasons(report, { target, fingerprint, now }), []);

  const changed = [{ ...applyDocs[0], meals: [{ mealId: 1, foods: [{ qty: 3 }] }] }];
  assert.match(verifiedDryRunReasons(report, { target, fingerprint: dietDocumentsFingerprint(changed), now }).join(), /documents differ/);
  assert.match(verifiedDryRunReasons({ ...report, ready: false }, { target, fingerprint, now }).join(), /did not pass/);
  assert.match(verifiedDryRunReasons({ ...report, replay: { mismatches: [{}] } }, { target, fingerprint, now }).join(), /replay mismatches/);
  assert.match(verifiedDryRunReasons({ ...report, dryRun: false }, { target, fingerprint, now }).join(), /not a dry-run/);
  assert.match(verifiedDryRunReasons(report, { target: { ...target, database: 'other' }, fingerprint, now }).join(), /target differs/);
  assert.match(verifiedDryRunReasons(report, { target, fingerprint, now: new Date('2026-12-03T12:00:00Z') }).join(), /old \(max 24 h\)/);
});
