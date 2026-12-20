import mongoose from 'mongoose';

import { migrationEnv } from './migration.env.js';

/**
 * Production migration mode - the only way a migration may touch the
 * production MongoDB target.
 *
 * It is never inferred from a database name. It is switched on explicitly with
 * MIGRATION_TARGET=production, and then every one of these must hold before
 * anything connects:
 *
 *   NODE_ENV=production
 *   MIGRATION_ALLOW_PRODUCTION=true              (the legacy-source rail)
 *   MIGRATION_EXPECT_SOURCE_HOST / _DATABASE     == MIGRATION_MYSQL_HOST / _DATABASE
 *   MIGRATION_EXPECT_TARGET_HOST / _DATABASE     == the MONGODB_URI cluster / database
 *   the target is not the development cluster, and is not the source host
 *   the process timezone is Asia/Kolkata         (legacy datetimes are IST wall
 *                                                 clock; host-local parsing must
 *                                                 be deterministic)
 *
 * Writes additionally need `--apply --confirm-production=<host>/<database>`
 * naming the target exactly. `--dry-run` together with `--apply` is refused
 * everywhere, in every mode.
 *
 * Outside production mode, a URI that points at the production cluster (or
 * NODE_ENV=production) is refused, so a leftover .env.production can never be
 * written to by accident. Development guards (dev-target.js) are unchanged.
 */

const IST_ZONES = new Set(['Asia/Kolkata', 'Asia/Calcutta']);

export const PRODUCTION_HOST_MARKER = () => process.env.MIGRATION_PRODUCTION_MONGO_HOST_MARKER || 'gogetfit-prod.';
const DEV_HOST_MARKER = () => process.env.MIGRATION_DEV_MONGO_HOST || 'gogetfit-dev.';

export const isProductionMode = (env = process.env) => env.MIGRATION_TARGET === 'production';

/** The cluster host and database named in a MongoDB URI, without credentials. */
export const parseMongoUri = (uri) => {
  const match = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)(?:\/([^?]*))?/.exec(String(uri ?? ''));
  return { host: match?.[1] ?? '', database: decodeURIComponent(match?.[2] ?? '') };
};

export const processTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Refuses a misconfigured production run - before any connection is opened. */
export const assertProductionTarget = (
  { requireMysql = true } = {},
  env = process.env,
  { timezone = processTimezone() } = {},
) => {
  const problems = [];
  const expect = {
    sourceHost: env.MIGRATION_EXPECT_SOURCE_HOST,
    sourceDatabase: env.MIGRATION_EXPECT_SOURCE_DATABASE,
    targetHost: env.MIGRATION_EXPECT_TARGET_HOST,
    targetDatabase: env.MIGRATION_EXPECT_TARGET_DATABASE,
  };
  const target = parseMongoUri(env.MONGODB_URI);

  if (env.NODE_ENV !== 'production') problems.push(`NODE_ENV is "${env.NODE_ENV ?? ''}", not "production"`);
  if (!IST_ZONES.has(timezone)) problems.push(`process timezone is "${timezone}", expected Asia/Kolkata (set TZ=Asia/Kolkata)`);

  if (!expect.targetHost || !expect.targetDatabase) {
    problems.push('MIGRATION_EXPECT_TARGET_HOST and MIGRATION_EXPECT_TARGET_DATABASE are required');
  } else {
    if (target.host !== expect.targetHost) problems.push(`MONGODB_URI cluster is "${target.host}", expected "${expect.targetHost}"`);
    if (target.database !== expect.targetDatabase) problems.push(`MONGODB_URI database is "${target.database}", expected "${expect.targetDatabase}"`);
  }
  if (!target.database) problems.push('MONGODB_URI names no database (the driver would silently use "test")');
  if (target.host.includes(DEV_HOST_MARKER())) problems.push(`target "${target.host}" is the development cluster`);

  if (requireMysql) {
    if (!migrationEnv.allowProduction) problems.push('MIGRATION_ALLOW_PRODUCTION is not set');
    if (!expect.sourceHost || !expect.sourceDatabase) {
      problems.push('MIGRATION_EXPECT_SOURCE_HOST and MIGRATION_EXPECT_SOURCE_DATABASE are required');
    } else {
      if (migrationEnv.mysql.host !== expect.sourceHost) problems.push(`MIGRATION_MYSQL_HOST does not match MIGRATION_EXPECT_SOURCE_HOST`);
      if (migrationEnv.mysql.database !== expect.sourceDatabase) problems.push(`MIGRATION_MYSQL_DATABASE "${migrationEnv.mysql.database}" does not match "${expect.sourceDatabase}"`);
    }
    if (migrationEnv.mysql.host && target.host && migrationEnv.mysql.host === target.host) {
      problems.push('source and target name the same host');
    }
  }

  if (problems.length > 0) {
    throw new Error(`Refusing production migration:\n  - ${problems.join('\n  - ')}`);
  }
  // Nothing may be created implicitly in production: Mongoose otherwise
  // builds indexes and creates collections as soon as a model is used, which
  // would write during a dry run. Indexes are created explicitly (and only)
  // by --apply runs, with createIndexes, which never drops one.
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  return { target, source: requireMysql ? { host: migrationEnv.mysql.host, database: migrationEnv.mysql.database } : null };
};

/** Outside production mode, nothing may point at the production target. */
export const assertNotProductionTarget = (env = process.env) => {
  if (isProductionMode(env)) return;
  const { host } = parseMongoUri(env.MONGODB_URI);
  if (env.NODE_ENV === 'production' || host.includes(PRODUCTION_HOST_MARKER())) {
    throw new Error(
      `Refusing to run: the MongoDB target (${host || 'unknown'}, NODE_ENV=${env.NODE_ENV ?? ''}) is production, but MIGRATION_TARGET=production is not set`,
    );
  }
};

/** Refuses the live connection unless it is exactly the expected production target. */
export const assertProductionConnection = (
  { uri = process.env.MONGODB_URI, name = mongoose.connection.name } = {},
  env = process.env,
) => {
  const { host } = parseMongoUri(uri);
  if (host !== env.MIGRATION_EXPECT_TARGET_HOST || name !== env.MIGRATION_EXPECT_TARGET_DATABASE) {
    throw new Error(
      `Refusing production migration: connected to ${host}/${name}, expected ${env.MIGRATION_EXPECT_TARGET_HOST}/${env.MIGRATION_EXPECT_TARGET_DATABASE}`,
    );
  }
  return { host, database: name };
};

/**
 * Command-line rails, applied by assertMigrationEnv to every script:
 *   - `--dry-run` with `--apply` is ambiguous and refused;
 *   - in production mode `--apply` must name the target:
 *     `--confirm-production=<host>/<database>`.
 */
export const assertCliFlags = (argv = process.argv.slice(2), env = process.env) => {
  const apply = argv.includes('--apply');
  if (apply && argv.includes('--dry-run')) {
    throw new Error('Refusing to run: both --apply and --dry-run were given; pass exactly one intent');
  }
  if (apply && isProductionMode(env)) {
    const expected = `${env.MIGRATION_EXPECT_TARGET_HOST}/${env.MIGRATION_EXPECT_TARGET_DATABASE}`;
    const confirm = argv.find((a) => a.startsWith('--confirm-production='))?.slice('--confirm-production='.length);
    if (confirm !== expected) {
      throw new Error(`Refusing production write: pass --confirm-production=${expected} to confirm the target`);
    }
  }
  return { apply };
};

/** One line for logs naming source and target - never credentials. */
export const describeTargets = (env = process.env) => {
  const { host, database } = parseMongoUri(env.MONGODB_URI);
  const mode = isProductionMode(env) ? 'PRODUCTION' : 'non-production';
  return `[${mode}] source mysql ${migrationEnv.mysql.host ?? '-'}/${migrationEnv.mysql.database ?? '-'} (read-only) -> target mongo ${host || '-'}/${database || '-'} (TZ ${processTimezone()})`;
};

/**
 * Media copies go through the backend's storage driver - today only the
 * local filesystem one: files land in STORAGE_LOCAL_ROOT on the machine that
 * runs the script, and their URL is STORAGE_PUBLIC_BASE_URL + path. In
 * production mode that is only valid on the production backend host with its
 * public HTTPS address, so anything else is refused rather than writing URLs
 * that cannot resolve (e.g. the emulator alias 10.0.2.2).
 */
export const assertProductionMediaStorage = (env = process.env, argv = process.argv.slice(2)) => {
  if (!isProductionMode(env)) return [];
  const problems = [];
  // --relative-media-urls (migration/config/media-storage.js) writes no host into
  // any document, so only the public-URL checks are moot for it; the
  // production-host check below still applies.
  const relative = argv.includes('--relative-media-urls');
  if (!relative) {
    const base = String(env.STORAGE_PUBLIC_BASE_URL ?? '');
    let host = '';
    try {
      const url = new URL(base);
      host = url.hostname;
      if (url.protocol !== 'https:') problems.push(`STORAGE_PUBLIC_BASE_URL "${base}" is not https`);
    } catch {
      problems.push(`STORAGE_PUBLIC_BASE_URL "${base}" is not a URL`);
    }
    if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) {
      problems.push(`STORAGE_PUBLIC_BASE_URL host "${host}" is private/emulator, not reachable by members`);
    }
  } else if ((env.STORAGE_DRIVER ?? 'local') !== 'local') {
    problems.push('--relative-media-urls needs STORAGE_DRIVER=local');
  }
  if ((env.STORAGE_DRIVER ?? 'local') === 'local' && env.MIGRATION_MEDIA_ON_PRODUCTION_HOST !== 'true') {
    problems.push('STORAGE_DRIVER=local writes files to THIS machine; run media stages on the production backend host and set MIGRATION_MEDIA_ON_PRODUCTION_HOST=true');
  }
  if (problems.length > 0 && argv.includes('--apply')) {
    throw new Error(`Refusing production media migration:\n  - ${problems.join('\n  - ')}`);
  }
  // A dry run only reads; it reports the blocker instead of failing.
  for (const problem of problems) console.warn(`[media blocker] ${problem}`);
  return problems;
};

/**
 * For scripts that write without an --apply flag (apply-workout-plans,
 * rollback-workout-plans): in production mode they must still name the
 * target with --confirm-production=<host>/<database>.
 */
export const assertProductionWriteConfirmed = (argv = process.argv.slice(2), env = process.env) => {
  if (!isProductionMode(env)) return;
  const expected = `${env.MIGRATION_EXPECT_TARGET_HOST}/${env.MIGRATION_EXPECT_TARGET_DATABASE}`;
  const confirm = argv.find((a) => a.startsWith('--confirm-production='))?.slice('--confirm-production='.length);
  if (confirm !== expected) {
    throw new Error(`Refusing production write: pass --confirm-production=${expected} to confirm the target`);
  }
};
