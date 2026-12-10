import path from 'node:path';

// First: the MongoDB logging plugin must be registered before any model compiles.
import './logging/register.js';

import compression from 'compression';
import express from 'express';
import mongoose from 'mongoose';

import env from './config/env.js';
import apiRoutes from './routes/index.js';
import { errorHandler, notFoundHandler } from './middleware/error.middleware.js';
import { createCorsMiddleware, resolveAllowedOrigins } from './middleware/cors.middleware.js';
import { instrumentRouter, requestContext, requestLogger } from './logging/index.js';

const app = express();
app.set('trust proxy', env.trustProxy);

// Request id, timing and response capture for every request (first, so even
// CORS refusals and body-parser errors are logged with their request).
app.use(requestContext);

// Gzip for responses over 1 KB whose type compresses (JSON, text). Images and
// video are already compressed and pass through untouched.
app.use(
  createCorsMiddleware(
    resolveAllowedOrigins({ configured: env.corsAllowedOrigins, isProduction: env.isProduction }),
  ),
);
app.use(compression());
app.use(express.json());
// API_REQUEST with the parsed payload (or, with a token, once requireAuth has verified it).
app.use(requestLogger);

app.get('/health', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'GOGETFIT backend is running',
    database: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
  });
});

// Serves locally stored uploads (profile pictures). Filenames are content
// hashes, so these URLs are immutable and safe to cache indefinitely.
app.use(
  env.storage.publicPath,
  express.static(path.resolve(env.storage.localRoot), {
    immutable: true,
    maxAge: '365d',
    index: false,
    dotfiles: 'deny',
  }),
);

// Every API middleware and controller logs its execution (and re-enters the
// request's logging context).
app.use('/api', instrumentRouter(apiRoutes));

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
