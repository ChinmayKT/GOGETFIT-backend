/**
 * Duplicate-phone comparison report for the eligible users (READ-ONLY).
 *
 *   node migration/scripts/report-duplicate-phones.js [--from=2026-01-01] [--to-exclusive=2026-12-02]
 *
 * For every phone number that an eligible user (see eligibility.extractor.js)
 * shares with another legacy account, lists every account on that number side
 * by side with its profile, enrollment and payment history, coach diet and
 * workout plans, progress updates, questionnaires and the other user-owned
 * legacy tables - plus a RECOMMENDATION, which is only a suggestion for the
 * owner's review:
 *
 *   PROPOSE_KEEP  exactly one account carries substantive history (plans,
 *                 payments, coach plans, progress, questionnaires, food logs)
 *                 and the others carry none of it
 *   REVIEW        anything else: history spread over several accounts, two
 *                 eligible accounts, or names that suggest different people
 *
 * Nothing is decided, merged, deleted or recorded here. MigrationConflict
 * documents are not touched. MariaDB is read through the read-only pool.
 * The report holds personal data (names, phones, emails): it is written only
 * to migration/reports/runs/, which is git-ignored.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { query, closePool } from '../config/mariadb.js';
import { assertMigrationEnv, describeMysqlTarget } from '../config/migration.env.js';
import {
  ELIGIBILITY_DEFAULTS,
  eligibleUserIdsSql,
} from '../extractors/eligibility.extractor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNS_DIR = path.join(__dirname, '..', 'reports', 'runs');

/** History that identifies the account the customer actually used. */
const SUBSTANTIVE = ['enrollments', 'payments', 'dietPlans', 'workoutPlans', 'progressUpdates', 'questionnaires', 'foodLogs'];
/** App usage that is real but light: reported, never decisive on its own. */
const LIGHT = ['calorieTargets', 'hydration', 'favourites', 'foodRequests', 'freeDietPlan'];

export const parseArgs = (argv) => {
  const value = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
  return {
    from: value('from') ?? ELIGIBILITY_DEFAULTS.from,
    toExclusive: value('to-exclusive') ?? (process.env.MIGRATION_ELIGIBILITY_TO_EXCLUSIVE || ELIGIBILITY_DEFAULTS.toExclusive),
  };
};

const normName = (s) => String(s ?? '').toLowerCase().replace(/[^a-z]/g, '');

/**
 * The recommendation for one group, from its accounts' history counts.
 * Pure, so it can be tested without a database.
 */
export const recommendGroup = (accounts) => {
  const substantive = accounts.filter((a) => SUBSTANTIVE.some((k) => (a.counts[k] ?? 0) > 0));
  const eligible = accounts.filter((a) => a.eligible);
  const names = new Set(accounts.map((a) => normName(a.firstName)).filter(Boolean));
  const nameNote = names.size > 1
    ? `different first names on one number (${names.size} distinct) - may be different people`
    : null;

  const blockers = [];
  if (eligible.length > 1) blockers.push(`${eligible.length} accounts are eligible for the 2026 migration`);
  if (substantive.length > 1) blockers.push(`history is spread over ${substantive.length} accounts`);
  if (substantive.length === 0) blockers.push('no account carries substantive history');
  if (substantive.length === 1 && eligible.length === 1 && eligible[0].userId !== substantive[0].userId) {
    blockers.push('the eligible account is not the one carrying the history');
  }

  if (blockers.length > 0) {
    return { recommendation: 'REVIEW', proposedUserId: null, reasons: [...blockers, ...(nameNote ? [nameNote] : [])] };
  }

  const keep = substantive[0];
  const othersLight = accounts
    .filter((a) => a.userId !== keep.userId && LIGHT.some((k) => (a.counts[k] ?? 0) > 0))
    .map((a) => a.userId);
  return {
    recommendation: 'PROPOSE_KEEP',
    proposedUserId: keep.userId,
    reasons: [
      `only user ${keep.userId} carries substantive history; the other account(s) carry none`,
      ...(othersLight.length ? [`light app data also on user(s) ${othersLight.join(', ')} (not migrated this round)`] : []),
      ...(nameNote ? [`note: ${nameNote}`] : []),
    ],
  };
};

const lifecycleOf = (e, today) => {
  if (e.delete_flg === '1') return 'deleted';
  if (e.start_flg !== '1' || !e.start_date || !e.end_date) return 'not_started';
  const start = String(e.start_date).slice(0, 10);
  const end = String(e.end_date).slice(0, 10);
  if (today < start) return 'scheduled';
  return today > end ? 'expired' : 'active';
};

const countBy = async (sql, ids) => {
  const rows = ids.length ? await query(sql, [ids]) : [];
  return new Map(rows.map((r) => [Number(r.user_id), r]));
};

export const buildReport = async ({ from, toExclusive }) => {
  const eligSql = eligibleUserIdsSql();
  const eligibleIds = new Set((await query(eligSql, [from, toExclusive])).map((r) => Number(r.user_id)));

  // Every account on a number that an eligible user shares with another account.
  const accountsRaw = await query(
    `SELECT u.user_id, u.first_name, u.last_name, u.email_id, u.phone_number, u.gender, u.age,
            u.city_name, u.user_type, u.create_date
       FROM m_user u
      WHERE u.phone_number IN (
              SELECT m.phone_number FROM m_user m
               WHERE m.user_id IN (${eligSql})
            )
        AND u.phone_number IN (SELECT phone_number FROM m_user GROUP BY phone_number HAVING COUNT(*) > 1)
      ORDER BY u.phone_number, u.user_id`,
    [from, toExclusive],
  );
  const ids = accountsRaw.map((r) => Number(r.user_id));

  const enrollments = ids.length
    ? await query(
      `SELECT e.enrollment_id, e.user_id, e.package_id, k.package_name, e.enroll_date, e.start_date, e.end_date,
              e.start_flg, e.delete_flg, p.status, p.amount, p.currency, p.payment_date
         FROM t_enrollment e
         LEFT JOIN t_payment p ON p.transaction_id = e.transaction_id
         LEFT JOIN m_package k ON k.package_id = e.package_id
        WHERE e.user_id IN (?) ORDER BY e.user_id, e.enroll_date`,
      [ids],
    )
    : [];
  const payments = await countBy(
    `SELECT user_id, COUNT(*) n, SUM(BINARY status = 'Success') ok, SUM(CASE WHEN BINARY status = 'Success' THEN amount ELSE 0 END) paid,
            GROUP_CONCAT(DISTINCT currency) currency
       FROM t_payment WHERE user_id IN (?) GROUP BY user_id`, ids);
  const diet = await countBy('SELECT user_id, COUNT(*) n, MAX(create_date) last FROM m_diet_plan WHERE user_id IN (?) GROUP BY user_id', ids);
  const workout = await countBy('SELECT user_id, COUNT(*) n, MAX(create_date) last FROM m_workout_plan WHERE user_id IN (?) GROUP BY user_id', ids);
  const updates = await countBy(
    `SELECT user_id, COUNT(*) n, SUM(weight IS NOT NULL AND weight <> 0) measured,
            SUM((front_image IS NOT NULL AND front_image <> '') + (back_image IS NOT NULL AND back_image <> '') + (side_image IS NOT NULL AND side_image <> '')) photos,
            MIN(update_date) first, MAX(update_date) last
       FROM m_user_updates WHERE user_id IN (?) GROUP BY user_id`, ids);
  const questionnaires = await countBy(
    `SELECT user_id, COUNT(*) n, MAX(create_date) last,
            SUM((front_image IS NOT NULL AND front_image <> '') + (back_image IS NOT NULL AND back_image <> '') + (side_image IS NOT NULL AND side_image <> '')) photos,
            GROUP_CONCAT(DISTINCT full_name SEPARATOR ' | ') names
       FROM m_user_questionnaire WHERE user_id IN (?) GROUP BY user_id`, ids);
  const foodLogs = await countBy('SELECT user_id, COUNT(*) n, MAX(log_date) last FROM t_food_log WHERE user_id IN (?) GROUP BY user_id', ids);
  const calories = await countBy('SELECT user_id, COUNT(*) n FROM m_user_calorie WHERE user_id IN (?) GROUP BY user_id', ids);
  const hydration = await countBy('SELECT user_id, COUNT(*) n FROM t_user_hydration WHERE user_id IN (?) GROUP BY user_id', ids);
  const favourites = await countBy('SELECT user_id, COUNT(*) n FROM r_user_food_favorite WHERE user_id IN (?) GROUP BY user_id', ids);
  const requests = await countBy('SELECT created_by AS user_id, COUNT(*) n FROM m_food_request WHERE created_by IN (?) GROUP BY created_by', ids);
  const freePlans = await countBy('SELECT user_id, COUNT(*) n FROM m_free_diet_plan WHERE user_id IN (?) GROUP BY user_id', ids);

  const [{ today }] = await query("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today");
  const n = (m, id) => Number(m.get(id)?.n ?? 0);

  const accounts = accountsRaw.map((u) => {
    const id = Number(u.user_id);
    const mine = enrollments.filter((e) => Number(e.user_id) === id);
    const lifecycles = mine.reduce((acc, e) => {
      const l = lifecycleOf(e, today);
      acc[l] = (acc[l] ?? 0) + 1;
      return acc;
    }, {});
    const lastActivity = [
      ...mine.map((e) => e.enroll_date),
      updates.get(id)?.last, foodLogs.get(id)?.last, diet.get(id)?.last, workout.get(id)?.last,
    ].filter(Boolean).map(String).sort().pop() ?? null;
    return {
      phone: u.phone_number,
      userId: id,
      eligible: eligibleIds.has(id),
      firstName: u.first_name,
      lastName: u.last_name,
      email: u.email_id,
      gender: u.gender,
      age: u.age,
      city: u.city_name,
      userType: u.user_type,
      registeredAt: u.create_date,
      lastActivity,
      counts: {
        enrollments: mine.length,
        payments: Number(payments.get(id)?.ok ?? 0),
        dietPlans: n(diet, id),
        workoutPlans: n(workout, id),
        progressUpdates: n(updates, id),
        questionnaires: n(questionnaires, id),
        foodLogs: n(foodLogs, id),
        calorieTargets: n(calories, id),
        hydration: n(hydration, id),
        favourites: n(favourites, id),
        foodRequests: n(requests, id),
        freeDietPlan: n(freePlans, id),
      },
      paidTotal: Number(payments.get(id)?.paid ?? 0),
      paymentCurrency: payments.get(id)?.currency ?? null,
      enrollmentStates: lifecycles,
      progress: {
        measured: Number(updates.get(id)?.measured ?? 0),
        photos: Number(updates.get(id)?.photos ?? 0),
        first: updates.get(id)?.first ?? null,
        last: updates.get(id)?.last ?? null,
      },
      questionnairePhotos: Number(questionnaires.get(id)?.photos ?? 0),
      questionnaireNames: questionnaires.get(id)?.names ?? null,
      plans: mine.map((e) => ({
        enrollmentId: Number(e.enrollment_id),
        package: e.package_name,
        enrollDate: e.enroll_date,
        startDate: e.start_date,
        endDate: e.end_date,
        state: lifecycleOf(e, today),
        paymentStatus: e.status,
        amount: e.amount === null ? null : Number(e.amount),
        paymentDate: e.payment_date,
      })),
    };
  });

  const groupsByPhone = new Map();
  for (const a of accounts) {
    if (!groupsByPhone.has(a.phone)) groupsByPhone.set(a.phone, []);
    groupsByPhone.get(a.phone).push(a);
  }
  const groups = [...groupsByPhone.entries()].map(([phone, members]) => ({
    phone,
    accounts: members,
    eligibleUserIds: members.filter((m) => m.eligible).map((m) => m.userId),
    ...recommendGroup(members),
  }));

  return {
    today,
    window: { from, toExclusive },
    totals: {
      eligibleUsers: eligibleIds.size,
      groups: groups.length,
      accounts: accounts.length,
      eligibleInGroups: accounts.filter((a) => a.eligible).length,
      proposeKeep: groups.filter((g) => g.recommendation === 'PROPOSE_KEEP').length,
      review: groups.filter((g) => g.recommendation === 'REVIEW').length,
      proposeKeepNotEligible: groups.filter((g) => g.recommendation === 'PROPOSE_KEEP' && !g.eligibleUserIds.includes(g.proposedUserId)).length,
    },
    groups,
  };
};

const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const toCsv = (report) => {
  const header = ['phone', 'recommendation', 'proposed_user_id', 'user_id', 'eligible_2026', 'first_name', 'last_name', 'email',
    'registered_at', 'last_activity', 'enrollments', 'active', 'expired', 'not_started', 'scheduled', 'success_payments', 'paid_total',
    'diet_plans', 'workout_plans', 'progress_updates', 'progress_photos', 'questionnaires', 'questionnaire_names', 'food_logs',
    'calorie_targets', 'hydration', 'favourites', 'food_requests', 'free_diet_plan', 'reasons'];
  const lines = [header.join(',')];
  for (const g of report.groups) {
    for (const a of g.accounts) {
      lines.push([
        g.phone, g.recommendation, g.proposedUserId, a.userId, a.eligible, a.firstName, a.lastName, a.email,
        a.registeredAt, a.lastActivity, a.counts.enrollments, a.enrollmentStates.active ?? 0, a.enrollmentStates.expired ?? 0,
        a.enrollmentStates.not_started ?? 0, a.enrollmentStates.scheduled ?? 0, a.counts.payments, a.paidTotal,
        a.counts.dietPlans, a.counts.workoutPlans, a.counts.progressUpdates, a.progress.photos, a.counts.questionnaires,
        a.questionnaireNames, a.counts.foodLogs, a.counts.calorieTargets, a.counts.hydration, a.counts.favourites,
        a.counts.foodRequests, a.counts.freeDietPlan, g.reasons.join('; '),
      ].map(csvCell).join(','));
    }
  }
  return `${lines.join('\n')}\n`;
};

export const runReport = async (argv = process.argv.slice(2)) => {
  assertMigrationEnv();
  const options = parseArgs(argv);
  console.log(`Source: ${describeMysqlTarget()} (read-only)`);
  const report = await buildReport(options);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await fs.mkdir(RUNS_DIR, { recursive: true });
  const base = path.join(RUNS_DIR, `duplicate-phones-${stamp}`);
  await fs.writeFile(`${base}.json`, JSON.stringify(report, null, 2));
  await fs.writeFile(`${base}.csv`, toCsv(report));
  console.log(JSON.stringify(report.totals, null, 2));
  console.log(`Written: ${base}.json and .csv (contains personal data; git-ignored folder)`);
  return report;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runReport()
    .then(() => closePool())
    .catch(async (error) => {
      console.error(error);
      await closePool();
      process.exitCode = 1;
    });
}
