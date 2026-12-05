import { DEFAULT_MONTHS, MAX_MONTHS, getDashboardAnalytics } from '../services/dashboard-analytics.service.js';
import { ERROR_CODES, badRequest } from '../utils/errors.js';

/** ?months= - how many IST months the trend charts cover (1-36, default 12). */
export const parseMonths = (raw) => {
  if (raw === undefined || raw === '') return DEFAULT_MONTHS;
  const months = Number(raw);
  if (!Number.isInteger(months) || months < 1 || months > MAX_MONTHS) {
    throw badRequest(ERROR_CODES.VALIDATION_ERROR, `months must be a whole number from 1 to ${MAX_MONTHS}`);
  }
  return months;
};

/** GET /api/admin/dashboard/analytics?months=12 - KPIs and monthly trends from the database. */
export const getAdminDashboardAnalytics = async (req, res, next) => {
  try {
    const data = await getDashboardAnalytics({ months: parseMonths(req.query.months) });
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};
