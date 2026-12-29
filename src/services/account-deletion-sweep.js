import { DELETION_SWEEP_INTERVAL_MS } from '../constants/account-deletion.js';
import { log } from '../logging/index.js';
import { AppError } from '../utils/errors.js';
import { sweepAccountDeletions } from './account-deletion.service.js';

/**
 * The in-process timer that resumes stuck or failed account deletions.
 * Kept in its own module: it does nothing but call the sweep.
 */
let sweepTimer = null;

const codeOf = (error) => (error instanceof AppError ? error.code : error?.code ? `DB_${error.code}` : error?.name || 'ERROR');

/** Started by server.js after the database connects; never in tests. */
export const startAccountDeletionSweep = () => {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    // Name and code only: an error message could carry personal data.
    sweepAccountDeletions().catch((error) => log('error', 'ACCOUNT_DELETION_SWEEP_FAILED', { error: { name: error?.name, code: codeOf(error) } }));
  }, DELETION_SWEEP_INTERVAL_MS);
  sweepTimer.unref();
};
