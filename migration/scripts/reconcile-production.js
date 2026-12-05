/**
 * Source-to-target reconciliation (READ-ONLY on both sides).
 *
 *   node migration/scripts/reconcile-production.js [--manifest-fingerprint=<sha256>]
 *
 * Compares the legacy source (through the read-only pool) with what the
 * MongoDB target holds, by legacy id:
 *   users        eligible manifest vs users with legacy.userId (missing ids
 *                split into "blocked by a pending duplicate-phone decision"
 *                and "missing for another reason")
 *   enrollments  every enrollment of the eligible users vs enrolledclients;
 *                the qualifying (window) subset: count, started/not started,
 *                paid amount by currency; unresolved user/plan/coach links
 *   payments     count, Success count, amount by currency, original amount,
 *                discount, duplicate transaction references
 *   catalog      packages, coupons, foods, free diet plans, workouts, FAQs,
 *                quotes; diet and workout plans of the eligible users
 * and checks the verified baseline (BASELINE below). Exit code 1 when any
 * check fails, so "migrated" is a checked claim, not a script's exit status.
 * Report: migration/reports/runs/reconcile-<stamp>.json.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import mongoose from 'mongoose';

import { closePool, query } from '../config/mariadb.js';
import { assertMigrationEnv, migrationEnv } from '../config/migration.env.js';
import { assertProductionConnection, describeTargets, isProductionMode } from '../config/production-target.js';
import { buildEligibilityManifest, loadAllowlist } from '../extractors/eligibility.extractor.js';
import { transformLegacyEnrollment } from '../transformers/enrollment.transformer.js';
import { enrollmentLifecycle } from '../../src/models/enrolled-client.model.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNS_DIR = path.join(__dirname, '..', 'reports', 'runs');

/** Verified by read-only production queries, 2026-12-02 (owner-approved baseline). */
export const BASELINE = Object.freeze({
  eligibleUsers: 629,
  qualifyingEnrollments: 690,
  allEnrollments: 787,
  enrollmentsBeforeWindow: 97,
  qualifyingAmountINR: 3788310,
  qualifyingStarted: 631,
  qualifyingNotStarted: 59,
  eligibleUsersInDuplicatePhoneGroups: 109,
});

const check = (checks, name, expected, actual, note = null) => {
  checks.push({ name, expected, actual, ok: expected === actual, ...(note ? { note } : {}) });
};

export const reconcile = async ({ expectedFingerprint = null } = {}) => {
  const source = migrationEnv.source;
  const db = mongoose.connection.db;
  const checks = [];
  const manifest = await buildEligibilityManifest();
  if (expectedFingerprint && expectedFingerprint !== manifest.fingerprint) {
    throw new Error(`Manifest fingerprint changed: expected ${expectedFingerprint}, source gives ${manifest.fingerprint}`);
  }
  const eligible = manifest.userIds;

  // ── source side ──
  const legacyEnrollments = await query(
    `SELECT e.enrollment_id, e.user_id, e.package_id, e.start_flg, e.delete_flg,
            p.transaction_id AS p_tx, p.status, p.amount, p.original_amount, p.discount_percent, p.currency,
            (BINARY p.status = 'Success' AND e.delete_flg = '0' AND p.payment_date >= ? AND p.payment_date < ?) AS qualifying
       FROM \`${migrationEnv.enrollmentTable}\` e
       LEFT JOIN \`${migrationEnv.paymentTable}\` p ON p.transaction_id = e.transaction_id
      WHERE e.user_id IN (?)`,
    [manifest.window.from, manifest.window.toExclusive, eligible.length ? eligible : [0]],
  );
  const qualifyingIds = new Set(legacyEnrollments.filter((e) => Number(e.qualifying) === 1).map((e) => Number(e.enrollment_id)));
  const [catalog] = await query(
    `SELECT (SELECT COUNT(*) FROM \`${migrationEnv.packageTable}\`) packages,
            (SELECT COUNT(*) FROM \`${migrationEnv.couponTable}\`) coupons,
            (SELECT COUNT(*) FROM \`${migrationEnv.foodTable}\` a JOIN \`${migrationEnv.foodEnergyTable}\` b ON b.food_id = a.food_id) foodsJoined,
            (SELECT COUNT(*) FROM \`${migrationEnv.foodTable}\`) foodsAll,
            (SELECT COUNT(*) FROM \`${migrationEnv.planTable}\`) freeDietPlans,
            (SELECT COUNT(*) FROM \`${migrationEnv.workoutTable}\`) workouts,
            (SELECT COUNT(*) FROM \`${migrationEnv.faqTable}\`) faqs,
            (SELECT COUNT(*) FROM \`${migrationEnv.quoteTable}\`) quotes`,
  );
  const [plans] = await query(
    `SELECT (SELECT COUNT(*) FROM m_diet_plan WHERE user_id IN (?)) dietPlans,
            (SELECT COUNT(*) FROM m_workout_plan WHERE user_id IN (?)) workoutPlans`,
    [eligible.length ? eligible : [0], eligible.length ? eligible : [0]],
  );

  // ── target side ──
  const users = await db.collection('users')
    .find({ 'legacy.source': source, 'legacy.userId': { $in: eligible } }, { projection: { 'legacy.userId': 1 } })
    .toArray();
  const migratedUserIds = new Set(users.map((u) => u.legacy.userId));
  const missingUsers = eligible.filter((id) => !migratedUserIds.has(id));
  const pending = await db.collection('migrationconflicts')
    .find({ status: 'pending', legacyUserIds: { $in: missingUsers } }, { projection: { legacyUserIds: 1, type: 1 } })
    .toArray();
  const blocked = new Set(pending.flatMap((c) => c.legacyUserIds).filter((id) => missingUsers.includes(id)));

  const enrollments = await db.collection('enrolledclients')
    .find(
      { 'legacy.source': source, 'legacy.enrollmentId': { $in: legacyEnrollments.map((e) => Number(e.enrollment_id)) } },
      { projection: { 'legacy.enrollmentId': 1, userId: 1, planId: 1, coachId: 1, hasStarted: 1, payment: 1 } },
    )
    .toArray();
  const byLegacy = new Map(enrollments.map((d) => [d.legacy.enrollmentId, d]));
  const userIdSet = new Set((await db.collection('users').find({ _id: { $in: enrollments.map((d) => d.userId) } }, { projection: { _id: 1 } }).toArray()).map((u) => String(u._id)));
  const planIdSet = new Set((await db.collection('gogetfitplans').find({}, { projection: { _id: 1 } }).toArray()).map((p) => String(p._id)));

  const qualifyingDocs = enrollments.filter((d) => qualifyingIds.has(d.legacy.enrollmentId));
  const amountBy = (docs) => docs.reduce((acc, d) => {
    const cur = d.payment?.currency ?? 'UNKNOWN';
    acc[cur] = (acc[cur] ?? 0) + Number(d.payment?.amount ?? 0);
    return acc;
  }, {});
  const missingEnrollments = legacyEnrollments
    .map((e) => Number(e.enrollment_id))
    .filter((id) => !byLegacy.has(id));
  const missingEnrollmentsOfBlockedUsers = legacyEnrollments
    .filter((e) => !byLegacy.has(Number(e.enrollment_id)) && blocked.has(Number(e.user_id)))
    .length;

  const txCounts = enrollments.reduce((m, d) => m.set(d.payment?.transactionId, (m.get(d.payment?.transactionId) ?? 0) + 1), new Map());
  const count = (name, filter = {}) => db.collection(name).countDocuments({ 'legacy.source': source, ...filter });

  const target = {
    users: users.length,
    enrollments: enrollments.length,
    qualifying: {
      enrollments: qualifyingDocs.length,
      started: qualifyingDocs.filter((d) => d.hasStarted).length,
      notStarted: qualifyingDocs.filter((d) => !d.hasStarted).length,
      amountByCurrency: amountBy(qualifyingDocs),
    },
    payments: {
      withPayment: enrollments.filter((d) => d.payment?.transactionId).length,
      success: enrollments.filter((d) => d.payment?.status === 'Success').length,
      amountByCurrency: amountBy(enrollments),
      originalAmount: enrollments.reduce((t, d) => t + Number(d.payment?.originalAmount ?? 0), 0),
      discountPercentRows: enrollments.filter((d) => Number(d.payment?.discountPercent ?? 0) > 0).length,
      duplicateTransactionRefs: [...txCounts.entries()].filter(([tx, n]) => tx && n > 1).length,
    },
    relationships: {
      unresolvedUser: enrollments.filter((d) => !userIdSet.has(String(d.userId))).length,
      unresolvedPlan: enrollments.filter((d) => !planIdSet.has(String(d.planId))).length,
      noCoach: enrollments.filter((d) => !d.coachId).length,
    },
    catalog: {
      packages: await count('gogetfitplans'),
      coupons: await count('coupons'),
      foods: await count('foods'),
      freeDietPlans: await count('freedietplans'),
      workouts: await count('workouts'),
      faqs: await count('faqs'),
      quotes: await count('quotes'),
      dietPlanDocuments: await count('dietplans'),
      dietPlansDistinctLegacy: (await db.collection('dietplans').distinct('legacy.dietPlanId', { 'legacy.source': source })).length,
      workoutPlans: await count('workoutplans'),
    },
  };

  // ── checks ──
  check(checks, 'manifest: eligible users', BASELINE.eligibleUsers, manifest.users);
  check(checks, 'manifest: qualifying enrollments', BASELINE.qualifyingEnrollments, manifest.qualifying.enrollments);
  check(checks, 'manifest: all enrollments of eligible users', BASELINE.allEnrollments, manifest.allEnrollmentsOfEligibleUsers);
  check(checks, 'manifest: enrollments before window', BASELINE.enrollmentsBeforeWindow, manifest.enrollmentsBeforeWindow);
  check(checks, 'manifest: qualifying amount INR', BASELINE.qualifyingAmountINR, manifest.qualifying.amountByCurrency.INR ?? 0);
  check(checks, 'manifest: qualifying started', BASELINE.qualifyingStarted, manifest.qualifying.started);
  check(checks, 'manifest: qualifying not started', BASELINE.qualifyingNotStarted, manifest.qualifying.notStarted);
  check(checks, 'users: migrated + blocked by pending decision = eligible', manifest.users, users.length + blocked.size,
    `${missingUsers.length - blocked.size} missing for another reason`);
  check(checks, 'enrollments: migrated + those of blocked users = all', legacyEnrollments.length, enrollments.length + missingEnrollmentsOfBlockedUsers);
  check(checks, 'enrollments: unresolved user links', 0, target.relationships.unresolvedUser);
  check(checks, 'enrollments: unresolved plan links', 0, target.relationships.unresolvedPlan);
  check(checks, 'payments: duplicate transaction refs', 0, target.payments.duplicateTransactionRefs);
  if (blocked.size === 0) {
    check(checks, 'qualifying: enrollments', manifest.qualifying.enrollments, target.qualifying.enrollments);
    check(checks, 'qualifying: started', manifest.qualifying.started, target.qualifying.started);
    check(checks, 'qualifying: not started', manifest.qualifying.notStarted, target.qualifying.notStarted);
    check(checks, 'qualifying: amount INR', manifest.qualifying.amountByCurrency.INR ?? 0, target.qualifying.amountByCurrency.INR ?? 0);
  }
  check(checks, 'catalog: packages', Number(catalog.packages), target.catalog.packages);
  check(checks, 'catalog: free diet plans', Number(catalog.freeDietPlans), target.catalog.freeDietPlans);
  check(checks, 'catalog: workouts', Number(catalog.workouts), target.catalog.workouts);
  check(checks, 'catalog: faqs', Number(catalog.faqs), target.catalog.faqs);
  check(checks, 'catalog: quotes', Number(catalog.quotes), target.catalog.quotes);

  return {
    finishedAt: new Date().toISOString(),
    targets: describeTargets(),
    manifest: { ...manifest, userIds: undefined },
    source: {
      enrollmentsOfEligibleUsers: legacyEnrollments.length,
      qualifyingEnrollments: qualifyingIds.size,
      catalog: Object.fromEntries(Object.entries(catalog).map(([k, v]) => [k, Number(v)])),
      dietPlansOfEligibleUsers: Number(plans.dietPlans),
      workoutPlansOfEligibleUsers: Number(plans.workoutPlans),
      notes: [
        'foods: the migration reads m_food INNER JOIN r_food_energy (foodsJoined); foods without nutrition are not migrated',
        'coupons: rows with a duplicate code or malformed data are reported as conflicts by the coupon migration, not written',
        'diet plans: one document per contiguous date run (segments); compare dietPlansDistinctLegacy with the source',
      ],
    },
    target,
    missing: {
      usersBlockedByPendingDecision: [...blocked].sort((a, b) => a - b),
      usersMissingOtherReason: missingUsers.filter((id) => !blocked.has(id)),
      enrollments: missingEnrollments,
    },
    checks,
    passed: checks.every((c) => c.ok),
  };
};

/**
 * Batch reconciliation (--allowlist=<csv>): every check is against the
 * source rows of exactly the allowlisted users - users, ALL their
 * enrollments, payments (count, Success, amount by currency), lifecycle
 * status per enrollment (the app's enrollmentLifecycle on both sides),
 * user/plan/coach links, coach ids vs legacy coach mapping, and their diet and
 * workout plans (legacy plan ids migrated vs source). Read-only.
 */
export const reconcileBatch = async ({ allowlistPath, expectedFingerprint = null, now = new Date() }) => {
  const source = migrationEnv.source;
  const db = mongoose.connection.db;
  const allow = await loadAllowlist(allowlistPath);
  if (expectedFingerprint && expectedFingerprint !== allow.fingerprint) {
    throw new Error(`Allowlist fingerprint changed: expected ${expectedFingerprint}, file gives ${allow.fingerprint}`);
  }
  const ids = allow.userIds;
  const checks = [];

  const legacy = await query(
    `SELECT e.*, p.transaction_id AS p_transaction_id, p.status AS p_status, p.amount AS p_amount, p.currency AS p_currency,
            p.payment_date AS p_payment_date
       FROM \`${migrationEnv.enrollmentTable}\` e
       LEFT JOIN \`${migrationEnv.paymentTable}\` p ON p.transaction_id = e.transaction_id
      WHERE e.user_id IN (?)`,
    [ids],
  );
  const legacyLife = new Map(legacy.map((r) => [Number(r.enrollment_id), enrollmentLifecycle(transformLegacyEnrollment(r, { source }), now)]));
  const [plans] = await query(
    `SELECT (SELECT COUNT(*) FROM m_diet_plan WHERE user_id IN (?)) dietPlans,
            (SELECT COUNT(*) FROM m_workout_plan WHERE user_id IN (?)) workoutPlans`,
    [ids, ids],
  );

  const users = await db.collection('users')
    .find({ 'legacy.source': source, 'legacy.userId': { $in: ids } }, { projection: { 'legacy.userId': 1, roles: 1 } }).toArray();
  const usersById = new Map(users.map((u) => [String(u._id), u]));
  const docs = await db.collection('enrolledclients')
    .find({ 'legacy.source': source, 'legacy.enrollmentId': { $in: legacy.map((r) => Number(r.enrollment_id)) } }).toArray();
  const byLegacy = new Map(docs.map((d) => [d.legacy.enrollmentId, d]));
  const allEnrollmentsOfUsers = await db.collection('enrolledclients').countDocuments({ userId: { $in: users.map((u) => u._id) } });
  const plansById = new Map((await db.collection('gogetfitplans').find({}).toArray()).map((p) => [String(p._id), p]));
  const coachIds = new Set((await db.collection('coaches').find({}, { projection: { _id: 1 } }).toArray()).map((c) => String(c._id)));

  const mismatches = [];
  for (const r of legacy) {
    const id = Number(r.enrollment_id);
    const d = byLegacy.get(id);
    if (!d) { mismatches.push({ enrollmentId: id, field: 'missing' }); continue; }
    const user = usersById.get(String(d.userId));
    if (!user || user.legacy.userId !== Number(r.user_id)) mismatches.push({ enrollmentId: id, field: 'user' });
    if (plansById.get(String(d.planId))?.legacy?.packageId !== Number(r.package_id)) mismatches.push({ enrollmentId: id, field: 'plan' });
    if (!d.coachId || !coachIds.has(String(d.coachId))) mismatches.push({ enrollmentId: id, field: 'coach' });
    if (Number(d.payment?.amount ?? NaN) !== Number(r.p_amount)) mismatches.push({ enrollmentId: id, field: 'payment.amount' });
    if ((d.payment?.status ?? null) !== (r.p_status ?? null)) mismatches.push({ enrollmentId: id, field: 'payment.status' });
    if ((d.payment?.transactionId ?? '') !== String(r.transaction_id ?? '').trim()) mismatches.push({ enrollmentId: id, field: 'payment.transactionId' });
    if (enrollmentLifecycle(d, now) !== legacyLife.get(id)) mismatches.push({ enrollmentId: id, field: 'lifecycle', legacy: legacyLife.get(id), mongo: enrollmentLifecycle(d, now) });
  }
  const sumBy = (rows, amount, currency) => rows.reduce((a, r) => ((a[currency(r)] = (a[currency(r)] ?? 0) + Number(amount(r) ?? 0)), a), {});
  const lifeCount = (map) => [...map.values()].reduce((a, l) => ((a[l] = (a[l] ?? 0) + 1), a), {});
  const txCounts = docs.reduce((m, d) => m.set(d.payment?.transactionId, (m.get(d.payment?.transactionId) ?? 0) + 1), new Map());
  const dietIds = await db.collection('dietplans').distinct('legacy.dietPlanId', { 'legacy.source': source, clientId: { $in: users.map((u) => u._id) } });
  const workoutDocs = await db.collection('workoutplans').countDocuments({ 'legacy.source': source, clientId: { $in: users.map((u) => u._id) } });
  const strangers = await db.collection('users').countDocuments({ 'legacy.source': source, 'legacy.userId': { $nin: ids } });

  check(checks, 'users migrated', ids.length, users.length);
  check(checks, 'no users outside the allowlist', 0, strangers);
  check(checks, 'enrollments migrated (all of the users)', legacy.length, docs.length);
  check(checks, 'no extra enrollments on these users', legacy.length, allEnrollmentsOfUsers);
  check(checks, 'Success payments', legacy.filter((r) => r.p_status === 'Success').length, docs.filter((d) => d.payment?.status === 'Success').length);
  check(checks, 'payment amount by currency', JSON.stringify(sumBy(legacy, (r) => r.p_amount, (r) => r.p_currency)), JSON.stringify(sumBy(docs, (d) => d.payment?.amount, (d) => d.payment?.currency)));
  check(checks, 'duplicate transaction refs', 0, [...txCounts.entries()].filter(([tx, n]) => tx && n > 1).length);
  check(checks, 'field / relationship / lifecycle mismatches', 0, mismatches.length);
  check(checks, 'clients have the client role', users.length, users.filter((u) => (u.roles ?? []).includes('client')).length);

  return {
    finishedAt: new Date().toISOString(),
    targets: describeTargets(),
    allowlist: { ...allow, userIds: undefined },
    source: {
      users: ids.length,
      enrollments: legacy.length,
      lifecycle: lifeCount(legacyLife),
      amountByCurrency: sumBy(legacy, (r) => r.p_amount, (r) => r.p_currency),
      dietPlans: Number(plans.dietPlans),
      workoutPlans: Number(plans.workoutPlans),
    },
    target: {
      users: users.length,
      enrollments: docs.length,
      lifecycle: lifeCount(new Map(docs.map((d) => [d.legacy.enrollmentId, enrollmentLifecycle(d, now)]))),
      amountByCurrency: sumBy(docs, (d) => d.payment?.amount, (d) => d.payment?.currency),
      dietPlansDistinctLegacy: dietIds.length,
      workoutPlans: workoutDocs,
    },
    mismatches,
    checks,
    passed: checks.every((c) => c.ok),
  };
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const expectedFingerprint = process.argv.find((a) => a.startsWith('--manifest-fingerprint='))?.slice('--manifest-fingerprint='.length) ?? null;
  Promise.resolve()
    .then(() => assertMigrationEnv())
    .then(() => mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false }))
    .then(() => (isProductionMode() ? assertProductionConnection() : null))
    .then(() => {
      const allowlistPath = process.argv.find((a) => a.startsWith('--allowlist='))?.slice('--allowlist='.length);
      return allowlistPath ? reconcileBatch({ allowlistPath, expectedFingerprint }) : reconcile({ expectedFingerprint });
    })
    .then(async (result) => {
      await fs.mkdir(RUNS_DIR, { recursive: true });
      const file = path.join(RUNS_DIR, `reconcile-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
      await fs.writeFile(file, JSON.stringify(result, null, 2));
      console.log(result.targets);
      console.table(result.checks.map((c) => ({ check: c.name, expected: c.expected, actual: c.actual, ok: c.ok ? 'OK' : 'FAIL', note: c.note ?? '' })));
      console.log(`source: ${JSON.stringify(result.source.catalog ?? result.source)}`);
      console.log(`target: ${JSON.stringify(result.target.catalog ?? result.target)}`);
      console.log(`RESULT: ${result.passed ? 'PASSED' : 'FAILED'}  -> ${file}`);
      if (!result.passed) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(`Reconciliation failed: ${error.message}`);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closePool().catch(() => {});
      await mongoose.disconnect().catch(() => {});
    });
}
