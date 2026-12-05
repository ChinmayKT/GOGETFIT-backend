import { getFinanceOverviewKpis, getRevenueByBusinessType, getRevenueByCoach, getRevenueByPackage } from '../services/finance-revenue.service.js';

/** GET /api/admin/finance/revenue/business-types - Brand Ambassadors / Coaching Plans / Renewals. */
export const getAdminRevenueByBusinessType = async (req, res, next) => {
  try {
    res.status(200).json({ success: true, data: await getRevenueByBusinessType() });
  } catch (error) {
    next(error);
  }
};

/** GET /api/admin/finance/revenue/packages - every purchased plan, ranked by revenue collected. */
export const getAdminRevenueByPackage = async (req, res, next) => {
  try {
    res.status(200).json({ success: true, data: await getRevenueByPackage() });
  } catch (error) {
    next(error);
  }
};

/** GET /api/admin/finance/revenue/coaches - enrollments and revenue per coach of the purchase. */
export const getAdminRevenueByCoach = async (req, res, next) => {
  try {
    res.status(200).json({ success: true, data: await getRevenueByCoach() });
  } catch (error) {
    next(error);
  }
};

/** GET /api/admin/finance/overview/kpis - the Finance Overview cards. */
export const getAdminFinanceOverviewKpis = async (req, res, next) => {
  try {
    res.status(200).json({ success: true, data: await getFinanceOverviewKpis() });
  } catch (error) {
    next(error);
  }
};
