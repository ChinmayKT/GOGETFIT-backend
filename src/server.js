import http from 'node:http';

// First of all: load .env / .env.production so every later module sees it.
import './config/load-env.js';

// Then: the MongoDB logging plugin must be registered before any model compiles.
import './logging/register.js';

import env, { assertRuntimeEnv } from './config/env.js';
import app from './app.js';
import {
  closeLogging,
  describeLogging,
  installProcessHandlers,
  log,
  runJob,
  serializeError,
  startRetentionSchedule,
  watchMongoConnection,
} from './logging/index.js';
import connectDatabase, { disconnectDatabase } from './config/database.js';
import User from './models/user.model.js';
import Otp from './models/otp.model.js';
import MigrationConflict from './models/migration-conflict.model.js';
import FreeDietPlan from './models/free-diet-plan.model.js';
import EnrolledClient from './models/enrolled-client.model.js';
import FoodLog from './models/food-log.model.js';
import WorkoutPlan from './models/workout-plan.model.js';
import WeeklyUpdate from './models/weekly-update.model.js';
import CoachMonthlyCapacity from './models/coach-monthly-capacity.model.js';
import CallRequest from './models/call-request.model.js';
import RevokedToken from './models/revoked-token.model.js';
import { ensureTalksIndexes } from './models/talks.models.js';
import { AccountDeletionEvent, AccountDeletionOperation, RetainedTransactionParty } from './models/account-deletion.model.js';
import { startAccountDeletionSweep } from './services/account-deletion-sweep.js';

/**
 * Unique indexes are hard database constraints, so they are built at startup
 * rather than being left to Mongoose's background autoIndex behaviour.
 */
const ensureIndexes = () =>
  runJob('STARTUP_INDEX_SYNC', async () => {
  await Promise.all([
    User.syncIndexes(),
    Otp.syncIndexes(),
    MigrationConflict.syncIndexes(),
    FreeDietPlan.syncIndexes(),
    EnrolledClient.syncIndexes(),
    // One food log per member per day.
    FoodLog.syncIndexes(),
    // The legacy-id unique index makes a migration re-run unable to duplicate a plan.
    WorkoutPlan.syncIndexes(),
    // One Weekly Update per member, enrollment and report date.
    WeeklyUpdate.syncIndexes(),
    // One capacity record per coach per month.
    CoachMonthlyCapacity.syncIndexes(),
    // Callback Requests: one request per member and idempotency key.
    CallRequest.syncIndexes(),
    // TALKS: one engagement per account and talk, one event per kind and day.
    ensureTalksIndexes(),
    // Logged-out pre-session tokens vanish once they would have expired (TTL).
    RevokedToken.syncIndexes(),
    // Account deletion: one unfinished deletion per account; TTL retention.
    AccountDeletionOperation.syncIndexes(),
    AccountDeletionEvent.syncIndexes(),
    RetainedTransactionParty.syncIndexes(),
  ]);
  return { processed: 15 };
  }, { rethrow: true });

/**
 * The listening callback can fire even when the bind failed (address() is then
 * null and an EADDRINUSE error event follows), so success is confirmed by the
 * address and failure is surfaced through the error event.
 */
const listen = (server, port) =>
  new Promise((resolve, reject) => {
    const onError = (error) => reject(error);

    server.once('error', onError);
    server.listen(port, () => {
      const address = server.address();
      if (!address) {
        
        reject(new Error(`Failed to bind to port ${port}`));
        return;
      }
      server.removeListener('error', onError);
      resolve(address);
    });
  });

const shutdown = async (server, signal) => {
  log('info', 'APP_SHUTDOWN_STARTED', { signal });

  await new Promise((resolve) => server.close(resolve));
  await disconnectDatabase().catch((error) => log('error', 'APP_SHUTDOWN_DB_CLOSE_FAILED', { error: serializeError(error) }));

  log('info', 'APP_SHUTDOWN_COMPLETED', { signal, uptimeSeconds: Math.round(process.uptime()) });
  await closeLogging();
  process.exit(0);
};

const startServer = async () => {
  const server = http.createServer(app);
  const startedAt = process.hrtime.bigint();

  // Uncaught exceptions / unhandled rejections: FATAL with stack, flush, exit 1.
  installProcessHandlers({
    onFatal: async () => {
      await new Promise((resolve) => server.close(resolve));
      await disconnectDatabase().catch(() => {});
    },
  });

  log('info', 'APP_STARTING', { nodeEnv: env.nodeEnv, port: env.port, logging: describeLogging() });

  try {
    assertRuntimeEnv();
    await connectDatabase();
    watchMongoConnection();
    await ensureIndexes();
    await listen(server, env.port);

    log('info', 'APP_STARTED', {
      message: `GOGETFIT backend running on port ${env.port} [${env.nodeEnv}]`,
      port: env.port,
      nodeEnv: env.nodeEnv,
      startupMs: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6),
    });
    startRetentionSchedule();
    // Retries unfinished account deletions; clears deletion feedback after 90 days.
    startAccountDeletionSweep();
  } catch (error) {
    log('fatal', 'APP_START_FAILED', { message: `Failed to start server: ${error.message}`, error: serializeError(error) });
    await disconnectDatabase().catch(() => {});
    await closeLogging();
    process.exit(1);
  }

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      shutdown(server, signal).catch(() => process.exit(1));
    });
  }

  return server;
};

startServer();
