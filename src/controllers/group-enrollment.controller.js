import {
  assignGroupMembers,
  getGroupPurchaseById,
  searchGroupCandidates,
  searchGroupPurchases,
} from '../services/group-enrollment.service.js';
import { validateAssignMembers, validateGroupSearch } from '../validators/group-enrollment.validator.js';

/** GET /api/admin/group-purchases?search= */
export const getGroupPurchases = async (req, res, next) => {
  try {
    res.status(200).json({ success: true, data: await searchGroupPurchases(validateGroupSearch(req.query)) });
  } catch (error) {
    next(error);
  }
};

/** GET /api/admin/group-purchases/:id */
export const getGroupPurchase = async (req, res, next) => {
  try {
    res.status(200).json({ success: true, data: { groupPurchase: await getGroupPurchaseById(req.params.id) } });
  } catch (error) {
    next(error);
  }
};

/** GET /api/admin/group-purchases/:id/candidates?search= - registered users only. */
export const getGroupCandidates = async (req, res, next) => {
  try {
    res.status(200).json({ success: true, data: await searchGroupCandidates(req.params.id, validateGroupSearch(req.query)) });
  } catch (error) {
    next(error);
  }
};

/** POST /api/admin/group-purchases/:id/members - all of them, or none. */
export const postGroupMembers = async (req, res, next) => {
  try {
    const result = await assignGroupMembers(req.params.id, validateAssignMembers(req.body), req.user._id);
    res.status(result.idempotentReplay ? 200 : 201).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};
