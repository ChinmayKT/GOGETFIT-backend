import { assertDevelopmentConnection, assertDevelopmentTarget } from './dev-target.js';
import {
  assertProductionConnection,
  assertProductionTarget,
  isProductionMode,
} from './production-target.js';

/**
 * The target guard for migrations that used to be development-only (diet
 * plans, workout plans, their apply/rollback). Outside production mode it is
 * exactly the development guard, unchanged. In explicit production mode
 * (MIGRATION_TARGET=production) it is the full production guard instead -
 * the development rail is replaced by a stricter one, never skipped.
 */
export const assertMigrationTarget = (env = process.env, label = 'run this migration', options = {}) => (
  isProductionMode(env)
    ? assertProductionTarget(options, env)
    : assertDevelopmentTarget(env, label)
);

export const assertMigrationConnection = (connection = {}, label = 'run this migration', env = process.env) => (
  isProductionMode(env)
    ? assertProductionConnection(connection, env)
    : assertDevelopmentConnection(connection, label)
);
