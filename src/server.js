import http from 'node:http';

import env, { assertRuntimeEnv } from './config/env.js';
import logger from './config/logger.js';
import app from './app.js';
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

/**
 * Unique indexes are hard database constraints, so they are built at startup
 * rather than being left to Mongoose's background autoIndex behaviour.
 */
const ensureIndexes = async () => {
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
  ]);
  logger.info('MongoDB indexes verified');
};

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
  logger.info(`${signal} received, shutting down`);

  await new Promise((resolve) => server.close(resolve));
  await disconnectDatabase().catch((error) => logger.error(error.message));

  process.exit(0);
};

const startServer = async () => {
  const server = http.createServer(app);

  try {
    assertRuntimeEnv();
    await connectDatabase();
    await ensureIndexes();
    await listen(server, env.port);

    logger.info(`GOGETFIT backend running on port ${env.port} [${env.nodeEnv}]`, undefined, {
      color: 'blue',
    });
  } catch (error) {
    logger.error(`Failed to start server: ${error.message}`);
    await disconnectDatabase().catch(() => {});
    process.exit(1);
  }

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      shutdown(server, signal).catch(() => process.exit(1));
    });
  }

  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', reason);
  });
  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception', error);
    process.exit(1);
  });

  return server;
};

startServer();
