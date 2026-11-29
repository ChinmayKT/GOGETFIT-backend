import logger from '../config/logger.js';
import {
  completeCallRequest,
  createCallRequest,
  getEligibility,
  getCallRequestById,
  listCallRequests,
  reopenCallRequest,
} from '../services/call-request.service.js';
import {
  assertObjectId,
  validateComplete,
  validateCreateCallRequest,
  validateListQuery,
} from '../validators/call-request.validator.js';

/** POST /api/call-requests - the member, from req.user only. */
export const postCallRequest = async (req, res, next) => {
  try {
    const { callRequest, created } = await createCallRequest(req.user._id, validateCreateCallRequest(req.body));
    if (created) logger.info(`Callback request ${callRequest.id} created by user ${req.user._id}`);
    res.status(created ? 201 : 200).json({ success: true, data: { callRequest } });
  } catch (error) {
    next(error);
  }
};

/** GET /api/call-requests/eligibility - live from the DB, never cached. */
export const getCallRequestEligibility = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.status(200).json({ success: true, data: await getEligibility(req.user._id) });
  } catch (error) {
    next(error);
  }
};

/** GET /api/admin/call-requests */
export const getAdminCallRequests = async (req, res, next) => {
  try {
    const result = await listCallRequests(validateListQuery(req.query));
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

/** GET /api/admin/call-requests/:id */
export const getAdminCallRequest = async (req, res, next) => {
  try {
    const callRequest = await getCallRequestById(assertObjectId(req.params.id));
    res.status(200).json({ success: true, data: { callRequest } });
  } catch (error) {
    next(error);
  }
};

/** PATCH /api/admin/call-requests/:id/complete */
export const patchCompleteCallRequest = async (req, res, next) => {
  try {
    const id = assertObjectId(req.params.id);
    const { comments } = validateComplete(req.body);
    const callRequest = await completeCallRequest(id, req.user._id, comments);
    res.status(200).json({ success: true, data: { callRequest } });
  } catch (error) {
    next(error);
  }
};

/** PATCH /api/admin/call-requests/:id/reopen */
export const patchReopenCallRequest = async (req, res, next) => {
  try {
    const callRequest = await reopenCallRequest(assertObjectId(req.params.id), req.user._id);
    res.status(200).json({ success: true, data: { callRequest } });
  } catch (error) {
    next(error);
  }
};
