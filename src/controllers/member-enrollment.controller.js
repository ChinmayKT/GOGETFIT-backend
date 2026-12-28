import { getMemberCoach, listMemberEnrollments, listMemberEnrollmentsPage } from '../services/member-enrollment.service.js';
import { validatePageQuery } from '../validators/cart.validator.js';
import { planStatusOf } from '../services/plan-lifecycle.service.js';

/**
 * The member's own enrollments and coach.
 *
 * The owner is `req.user._id`, which `requireAuth` took from the verified
 * token. No handler here reads a userId from the query or the body, so there is
 * no parameter with which one member could ask for another's purchases.
 */

/**
 * GET /api/users/me/enrollments - every plan the member has bought, newest
 * first. With `?page=` it is My Orders' paged list instead: 25 rows a page plus
 * `pagination`, and no `current` (the unpaged read stays the source for it).
 */
export const getMyEnrollments = async (req, res, next) => {
  try {
    if (req.query.page !== undefined) {
      const result = await listMemberEnrollmentsPage(req.user._id, validatePageQuery(req.query), new Date(), req.timezone);
      res.status(200).json({ success: true, data: result });
      return;
    }
    const result = await listMemberEnrollments(req.user._id, new Date(), req.timezone);
    res.status(200).json({
      success: true,
      data: {
        enrollments: result.enrollments,
        total: result.total,
        current: result.current,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/users/me/coach - the coach on the member's active enrollment.
 *
 * 200 with `coach: null` when there is no active plan: having no coach is a
 * normal state, not a missing resource.
 */
export const getMyCoach = async (req, res, next) => {
  try {
    const result = await getMemberCoach(req.user._id, new Date(), req.timezone);
    res.status(200).json({
      success: true,
      data: { coach: result?.coach ?? null, enrollment: result?.enrollment ?? null },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/users/me/plan-status - the member's plan state for the app's
 * shared plan-status cache (planStatusOf). Informational: every protected
 * endpoint still checks the plan itself.
 */
export const getMyPlanStatus = async (req, res, next) => {
  try {
    res.status(200).json({ success: true, data: { planStatus: await planStatusOf(req.user._id, new Date(), req.timezone) } });
  } catch (error) {
    next(error);
  }
};
