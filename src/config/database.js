import mongoose from 'mongoose';

import { log, watchMongoConnection } from '../logging/index.js';

export const connectDatabase = async () => {
  const uri = process.env.MONGODB_URI;

  if (!uri) {
    throw new Error('MONGODB_URI is not defined. Set it in your .env file.');
  }

  // Connection loss after a successful start must not be silent: connected,
  // disconnected, reconnected, errors and pool checkout failures are logged.
  watchMongoConnection();

  try {
    await mongoose.connect(uri);
  } catch (error) {
    log('fatal', 'DB_CONNECTION_FAILED', { error: error });
    throw error;
  }
  // The driver client exists now: watch its pool events too.
  watchMongoConnection();

  return mongoose.connection;
};

export const disconnectDatabase = async () => {
  await mongoose.connection.close();
  log('info', 'DB_CONNECTION_CLOSED', {});
};

export default connectDatabase;
