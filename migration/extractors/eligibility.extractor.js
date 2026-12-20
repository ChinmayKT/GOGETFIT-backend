/**
 * The approved production eligibility rule (owner decision, 2026-12-02):
 *
 *   A legacy user is eligible when they have at least one enrollment whose
 *   payment was recorded in the window [from, toExclusive) - by default
 *   2026-01-01 00:00:00 up to (not including) 2026-12-02 00:00:00, i.e. 1 Jan
 *   to 1 Dec 2026 inclusive - where
 *     - the purchase date is the server-recorded t_payment.payment_date,
 *     - the payment status is exactly 'Success' (BINARY compare),
 *     - the enrollment is not deleted (delete_flg = '0'),
 *     - the enrollment is linked to its payment through transaction_id,
 *     - the user still exists in m_user.
 *
 * Eligibility only decides WHICH USERS migrate. Every enrollment of an
 * eligible user migrates, whatever its year (see extractEnrollments
 * `userIds`), so a member's plan history stays whole.
 *
 * The window bounds are bound parameters, never interpolated.
 */
import crypto from 'node:crypto';

import { query } from '../config/mariadb.js';
import { migrationEnv } from '../config/migration.env.js';

export const ELIGIBILITY_DEFAULTS = Object.freeze({
  from: '2026-01-01 00:00:00',
  toExclusive: '2026-12-02 00:00:00',
});

/**
 * The window in force for this process: the defaults, with the end moved by
 * MIGRATION_ELIGIBILITY_TO_EXCLUSIVE for a later owner-approved batch (batch 3,
 * 2026-12-20, used 2026-12-21 00:00:00). The rule itself never changes - only
 * how late a qualifying payment may be.
 */
export const eligibilityWindow = (env = process.env) => {
  const window = {
    from: ELIGIBILITY_DEFAULTS.from,
    toExclusive: env.MIGRATION_ELIGIBILITY_TO_EXCLUSIVE || ELIGIBILITY_DEFAULTS.toExclusive,
  };
  assertWindow(window);
  return window;
};

const DATETIME = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?$/;

/** The SELECT DISTINCT user_id statement; takes [from, toExclusive]. */
export const eligibleUserIdsSql = ({
  enrollmentTable = migrationEnv.enrollmentTable,
  paymentTable = migrationEnv.paymentTable,
  userTable = migrationEnv.userTable,
} = {}) => `SELECT DISTINCT e.user_id
    FROM \`${enrollmentTable}\` e
    JOIN \`${paymentTable}\` p ON p.transaction_id = e.transaction_id
    JOIN \`${userTable}\` u ON u.user_id = e.user_id
   WHERE BINARY p.status = 'Success'
     AND e.delete_flg = '0'
     AND p.payment_date >= ?
     AND p.payment_date < ?`;

export const assertWindow = ({ from, toExclusive }) => {
  if (!DATETIME.test(String(from)) || !DATETIME.test(String(toExclusive))) {
    throw new Error(`Eligibility window must be "YYYY-MM-DD[ HH:MM:SS]" values, got ${from} / ${toExclusive}`);
  }
  if (String(from) >= String(toExclusive)) throw new Error('Eligibility window is empty (from >= toExclusive)');
};

/** A stable fingerprint of a sorted id list: the manifest identity. */
export const fingerprintIds = (ids) => crypto
  .createHash('sha256')
  .update([...ids].sort((a, b) => a - b).join(','))
  .digest('hex');

/**
 * The eligible-user manifest: sorted legacy user ids, the qualifying
 * enrollments' summary and a fingerprint every later stage re-checks.
 */
export const buildEligibilityManifest = async (window = eligibilityWindow()) => {
  assertWindow(window);
  const params = [window.from, window.toExclusive];
  const userIds = (await query(eligibleUserIdsSql(), params))
    .map((r) => Number(r.user_id))
    .sort((a, b) => a - b);

  const [qualifying] = await query(
    `SELECT COUNT(*) AS enrollments,
            COUNT(DISTINCT e.transaction_id) AS transactions,
            SUM(e.start_flg = '1') AS started,
            SUM(e.start_flg <> '1' OR e.start_flg IS NULL) AS notStarted,
            MIN(p.payment_date) AS firstPayment,
            MAX(p.payment_date) AS lastPayment
       FROM \`${migrationEnv.enrollmentTable}\` e
       JOIN \`${migrationEnv.paymentTable}\` p ON p.transaction_id = e.transaction_id
       JOIN \`${migrationEnv.userTable}\` u ON u.user_id = e.user_id
      WHERE BINARY p.status = 'Success' AND e.delete_flg = '0'
        AND p.payment_date >= ? AND p.payment_date < ?`,
    params,
  );
  const amounts = await query(
    `SELECT p.currency, SUM(p.amount) AS amount
       FROM \`${migrationEnv.enrollmentTable}\` e
       JOIN \`${migrationEnv.paymentTable}\` p ON p.transaction_id = e.transaction_id
       JOIN \`${migrationEnv.userTable}\` u ON u.user_id = e.user_id
      WHERE BINARY p.status = 'Success' AND e.delete_flg = '0'
        AND p.payment_date >= ? AND p.payment_date < ?
      GROUP BY p.currency`,
    params,
  );
  const [all] = userIds.length
    ? await query(
      `SELECT COUNT(*) AS enrollments, SUM(p.payment_date < ?) AS beforeWindow
         FROM \`${migrationEnv.enrollmentTable}\` e
         LEFT JOIN \`${migrationEnv.paymentTable}\` p ON p.transaction_id = e.transaction_id
        WHERE e.user_id IN (?)`,
      [window.from, userIds],
    )
    : [{ enrollments: 0, beforeWindow: 0 }];

  return {
    window: { ...window },
    userIds,
    users: userIds.length,
    fingerprint: fingerprintIds(userIds),
    qualifying: {
      enrollments: Number(qualifying.enrollments),
      transactions: Number(qualifying.transactions),
      started: Number(qualifying.started ?? 0),
      notStarted: Number(qualifying.notStarted ?? 0),
      firstPayment: qualifying.firstPayment,
      lastPayment: qualifying.lastPayment,
      amountByCurrency: Object.fromEntries(amounts.map((a) => [a.currency, Number(a.amount)])),
    },
    allEnrollmentsOfEligibleUsers: Number(all.enrollments),
    enrollmentsBeforeWindow: Number(all.beforeWindow ?? 0),
  };
};

/**
 * An explicit batch allowlist (owner-approved), as an alternative to the
 * eligibility rule: the distinct "Legacy User ID" values of a CSV such as
 * migration/reports/runs/priority-49-customers-verified.csv. Same shape as
 * the manifest's identity (sorted ids + fingerprint), so the scoped user and
 * enrollment code paths use it unchanged. Ids outside the eligible manifest
 * are refused - an allowlist narrows the rule, it never widens it.
 */
export const loadAllowlist = async (csvPath, { requireEligible = true } = {}) => {
  const { readFile } = await import('node:fs/promises');
  const [header, ...lines] = (await readFile(csvPath, 'utf8')).trim().split(/\r?\n/);
  const column = header.split(',').indexOf('Legacy User ID');
  if (column === -1) throw new Error(`${csvPath} has no "Legacy User ID" column`);
  const userIds = [...new Set(lines.map((line) => Number(line.split(',')[column])))].sort((a, b) => a - b);
  if (userIds.some((id) => !Number.isInteger(id) || id <= 0)) throw new Error(`${csvPath} holds a non-integer Legacy User ID`);
  if (requireEligible) {
    const manifest = await buildEligibilityManifest();
    const eligible = new Set(manifest.userIds);
    const outside = userIds.filter((id) => !eligible.has(id));
    if (outside.length) throw new Error(`Allowlist ids not in the eligible manifest: ${outside.join(', ')}`);
  }
  return { source: csvPath, userIds, users: userIds.length, fingerprint: fingerprintIds(userIds) };
};
