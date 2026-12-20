/**
 * Loads the backend's env file into process.env. Imported for its side effect
 * before anything reads configuration (see src/server.js and ./env.js).
 *
 * Which file:
 *   1. DOTENV_CONFIG_PATH, when set (explicit override, e.g. `npm run start:prod`).
 *   2. .env.production when the process was started with NODE_ENV=production -
 *      on Plesk that is the Node.js "Application Mode: production" setting.
 *   3. .env otherwise (local development and staging).
 *
 * Relative paths resolve against the backend root, not the working directory,
 * because a host such as Plesk may start the app from another folder.
 *
 * Production never falls back to .env: if .env.production is absent nothing is
 * loaded, and the variables must come from the host (Plesk's custom environment
 * variables); assertRuntimeEnv() then reports anything still missing.
 *
 * Variables already set in the process environment always win over the file.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';

export const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The env file to load for the given process environment, as an absolute path. */
export const resolveEnvFilePath = (processEnv = process.env, root = BACKEND_ROOT) => {
  const explicit = (processEnv.DOTENV_CONFIG_PATH ?? '').trim();
  if (explicit) return path.resolve(root, explicit);
  const file = processEnv.NODE_ENV === 'production' ? '.env.production' : '.env';
  return path.join(root, file);
};

/** Loads the selected file (if it exists) and returns which file that was. */
export const loadEnvFile = (processEnv = process.env, root = BACKEND_ROOT) => {
  const filePath = resolveEnvFilePath(processEnv, root);
  if (!fs.existsSync(filePath)) return { path: filePath, loaded: false };
  dotenv.config({ path: filePath, processEnv });
  return { path: filePath, loaded: true };
};

export const envFile = loadEnvFile();
