import mongoose from 'mongoose';

import { BANNER_DESTINATIONS, BANNER_NAME_MAX, BANNER_TARGET_KIND, BANNER_TARGET_REQUIRED } from '../models/banner.model.js';
import { ERROR_CODES, badRequest } from '../utils/errors.js';
import { MAX_PAGE } from '../utils/pagination.js';

const fail = (message) => {
  throw badRequest(ERROR_CODES.VALIDATION_ERROR, message);
};

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const EDITABLE = ['name', 'isActive', 'isAlwaysVisible', 'startDate', 'endDate', 'displayOrder', 'destination', 'targetId'];
const MAX_ORDER = 10_000;

const validateName = (value) => {
  if (typeof value !== 'string' || value.trim() === '') fail('name is required');
  const name = value.trim();
  if (name.length > BANNER_NAME_MAX) fail(`name must be at most ${BANNER_NAME_MAX} characters`);
  return name;
};

/** yyyy-mm-dd, stored as that calendar day at UTC midnight (the coupon convention); null = no date. */
const validateDay = (value, label) => {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(`${label} must be a date (yyyy-mm-dd)`);
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) fail(`${label} must be a valid date`);
  return date;
};

const validateOrder = (value) => {
  if (!Number.isInteger(value) || value < 1 || value > MAX_ORDER) fail(`displayOrder must be a whole number from 1 to ${MAX_ORDER}`);
  return value;
};

const validateDestination = (value) => {
  if (!BANNER_DESTINATIONS.includes(value)) fail(`destination must be one of: ${BANNER_DESTINATIONS.join(', ')}`);
  return value;
};

const validateTargetId = (value) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !mongoose.isValidObjectId(value)) fail('targetId must be a valid id');
  return value;
};

const assertShape = (body) => {
  if (!isPlainObject(body)) fail('A JSON body is required');
  const unknown = Object.keys(body).filter((k) => !EDITABLE.includes(k));
  if (unknown.length) fail(`Unknown field(s): ${unknown.join(', ')}`);
};

const validateBoolean = (value, label) => {
  if (typeof value !== 'boolean') fail(`${label} must be true or false`);
  return value;
};

/**
 * The schedule and the destination/target pair, checked on the merged result so
 * a PATCH can never leave a date range half-set, dates on an always-visible
 * banner, a coach id on a Results banner or a Talks banner without a talk.
 */
export const assertBannerConsistent = ({ isAlwaysVisible, startDate, endDate, destination, targetId }) => {
  if (isAlwaysVisible) {
    if (startDate || endDate) fail('An always-visible banner has no startDate or endDate');
  } else {
    if (!startDate) fail('startDate is required for a date-range banner');
    if (!endDate) fail('endDate is required for a date-range banner');
    if (startDate.getTime() > endDate.getTime()) fail('endDate must be on or after startDate');
  }
  const kind = BANNER_TARGET_KIND[destination];
  if (kind && !targetId && BANNER_TARGET_REQUIRED.includes(destination)) fail(`targetId is required: choose a ${kind}`);
  if (!kind && targetId) fail(`targetId is not used by the ${destination} destination`);
};

export const validateCreateBanner = (body = {}) => {
  assertShape(body);
  const banner = {
    name: validateName(body.name),
    isActive: body.isActive === undefined ? true : body.isActive,
    isAlwaysVisible: body.isAlwaysVisible === undefined ? false : validateBoolean(body.isAlwaysVisible, 'isAlwaysVisible'),
    startDate: body.startDate === undefined ? null : validateDay(body.startDate, 'startDate'),
    endDate: body.endDate === undefined ? null : validateDay(body.endDate, 'endDate'),
    displayOrder: validateOrder(body.displayOrder),
    destination: validateDestination(body.destination),
    targetId: validateTargetId(body.targetId),
  };
  if (typeof banner.isActive !== 'boolean') fail('isActive must be true or false');
  assertBannerConsistent(banner);
  return banner;
};

/** PATCH: any subset; the service re-checks the merged banner with assertBannerConsistent. */
export const validateUpdateBanner = (body = {}) => {
  assertShape(body);
  const patch = {};
  if (body.name !== undefined) patch.name = validateName(body.name);
  if (body.isActive !== undefined) {
    if (typeof body.isActive !== 'boolean') fail('isActive must be true or false');
    patch.isActive = body.isActive;
  }
  if (body.isAlwaysVisible !== undefined) patch.isAlwaysVisible = validateBoolean(body.isAlwaysVisible, 'isAlwaysVisible');
  if (body.startDate !== undefined) patch.startDate = validateDay(body.startDate, 'startDate');
  if (body.endDate !== undefined) patch.endDate = validateDay(body.endDate, 'endDate');
  if (body.displayOrder !== undefined) patch.displayOrder = validateOrder(body.displayOrder);
  if (body.destination !== undefined) patch.destination = validateDestination(body.destination);
  if (body.targetId !== undefined) patch.targetId = validateTargetId(body.targetId);
  if (Object.keys(patch).length === 0) fail('No editable fields supplied');
  return patch;
};

/** ?search&status&page&pageSize - every page is 25: pageSize is checked for shape only, never a cap. */
export const validateBannerListQuery = (query = {}) => {
  const out = { search: '', status: '', page: 1 };
  if (query.search !== undefined) {
    if (typeof query.search !== 'string') fail('search must be a string');
    out.search = query.search.trim();
    if (out.search.length > 100) fail('search must be at most 100 characters');
  }
  if (query.status !== undefined && query.status !== '') {
    if (!['active', 'inactive'].includes(query.status)) fail('status must be active or inactive');
    out.status = query.status;
  }
  for (const key of ['page', 'pageSize']) {
    if (query[key] === undefined) continue;
    const n = Number(query[key]);
    if (!Number.isInteger(n) || n < 1) fail(`${key} must be a whole number from 1`);
    if (key === 'page') out.page = Math.min(n, MAX_PAGE);
  }
  return out;
};

/** { position }: the 1-based slot in the full carousel order to move to. */
export const validateMoveBanner = (body = {}) => {
  const position = isPlainObject(body) ? body.position : undefined;
  if (!Number.isInteger(position) || position < 1 || position > MAX_ORDER) fail(`position must be a whole number from 1 to ${MAX_ORDER}`);
  return position;
};
