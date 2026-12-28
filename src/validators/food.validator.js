import { FOOD_STATUSES, FOOD_TYPES, FOOD_UNITS } from '../models/food.model.js';
import { SORT_KEYS } from '../services/food.service.js';
import { ERROR_CODES, badRequest } from '../utils/errors.js';

/**
 * Backend-owned validation for the Food Database. The portal validates too, but
 * nothing reaches MongoDB on its word.
 *
 * The legacy Add Food form validated almost nothing - its client-side rules
 * never ran at all, and it accepted negative and absurd numbers (see
 * docs/add-food-legacy.md). Those defects are deliberately not carried over.
 * The limits below are wide enough that every one of the 960 migrated foods
 * stays editable: the largest migrated values are name 38 chars, quantity 600,
 * calories 1190, fat 100, carbs 123, protein 100.
 */

const MAX_NAME = 120;
const MAX_BRAND = 80;
const MAX_NOTES = 500;
const MAX_QUANTITY = 10_000;
const MAX_CALORIES = 20_000;
const MAX_MACRO = 5_000;

const fail = (message) => {
  throw badRequest(ERROR_CODES.VALIDATION_ERROR, message);
};

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const numberIn = (value, { min, max, label, exclusiveMin = false }) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${label} must be a number`);
  if (exclusiveMin ? value <= min : value < min) {
    fail(exclusiveMin ? `${label} must be greater than ${min}` : `${label} must be at least ${min}`);
  }
  if (value > max) fail(`${label} must be at most ${max}`);
  return value;
};

const validateEnum = (value, allowed, label) => {
  if (typeof value !== 'string' || !allowed.includes(value)) fail(`${label} must be one of: ${allowed.join(', ')}`);
  return value;
};

const requiredText = (value, { label, max }) => {
  if (typeof value !== 'string' || value.trim() === '') fail(`${label} is required`);
  const text = value.trim();
  if (text.length > max) fail(`${label} must be at most ${max} characters`);
  return text;
};

/** Optional text: absent stays absent, blank becomes null. */
const optionalText = (value, { label, max }) => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') fail(`${label} must be a string`);
  const text = value.trim();
  if (text.length > max) fail(`${label} must be at most ${max} characters`);
  return text === '' ? null : text;
};

const validateServingQuantity = (value) =>
  // A portion of zero describes nothing, so nutrition attached to it cannot be read.
  numberIn(value, { min: 0, max: MAX_QUANTITY, label: 'servingQuantity', exclusiveMin: true });

const NUTRITION_FIELDS = ['calories', 'fat', 'carbs', 'protein'];

// 0 is legitimate (water has no macros); negative never is.
const validateNutrient = (field, value) =>
  numberIn(value, { min: 0, max: field === 'calories' ? MAX_CALORIES : MAX_MACRO, label: field });

/**
 * Fields a client may never set. Rejected loudly rather than dropped silently,
 * so a portal bug surfaces instead of appearing to work.
 *
 * `legacy` and `migration` are here because a migrated food's legacy identity is
 * immutable: it is how the migration recognises that food, and inventing one on
 * a portal food would disguise it as legacy data.
 */
const FORBIDDEN_FIELDS = [
  'id',
  '_id',
  'legacy',
  'migration',
  'createdBy',
  'updatedBy',
  'createdAt',
  'updatedAt',
  'deletedAt',
  'deletedBy',
  // The picture has its own upload/remove endpoints; never part of a food write.
  'image',
];

const ALLOWED_FIELDS = ['name', 'foodType', 'brand', 'servingUnit', 'servingQuantity', ...NUTRITION_FIELDS, 'notes', 'status'];

/**
 * The pre-flattening nested shape. Refused with a pointer to the flat fields,
 * so a client still sending it learns what changed instead of seeing "unknown".
 */
const REPLACED_FIELDS = {
  serving: 'servingUnit, servingQuantity',
  nutrition: NUTRITION_FIELDS.join(', '),
};

const assertShape = (body) => {
  if (!isPlainObject(body)) fail('A JSON body is required');
  const forbidden = FORBIDDEN_FIELDS.filter((field) => Object.prototype.hasOwnProperty.call(body, field));
  if (forbidden.length > 0) fail(`Field(s) not accepted from the client: ${forbidden.join(', ')}`);
  for (const [field, replacement] of Object.entries(REPLACED_FIELDS)) {
    if (Object.prototype.hasOwnProperty.call(body, field)) fail(`${field} is no longer accepted; send ${replacement}`);
  }
  const unknown = Object.keys(body).filter((key) => !ALLOWED_FIELDS.includes(key));
  if (unknown.length > 0) fail(`Unknown field(s): ${unknown.join(', ')}`);
};

export const validateCreateFood = (body = {}) => {
  assertShape(body);

  const food = {
    name: requiredText(body.name, { label: 'name', max: MAX_NAME }),
    foodType: validateEnum(body.foodType, FOOD_TYPES, 'foodType'),
    brand: optionalText(body.brand, { label: 'brand', max: MAX_BRAND }) ?? null,
    servingUnit: validateEnum(body.servingUnit, FOOD_UNITS, 'servingUnit'),
    servingQuantity: validateServingQuantity(body.servingQuantity),
    calories: validateNutrient('calories', body.calories),
    fat: validateNutrient('fat', body.fat),
    carbs: validateNutrient('carbs', body.carbs),
    protein: validateNutrient('protein', body.protein),
    notes: optionalText(body.notes, { label: 'notes', max: MAX_NOTES }) ?? null,
    status: body.status === undefined ? 'active' : validateEnum(body.status, FOOD_STATUSES, 'status'),
  };

  // Deliberately NOT checked: whether another food has this name. Legacy holds
  // the same name many times with a different brand, unit or quantity, and each
  // is its own food. _id is the identity.
  return food;
};

/** Partial update: only the supplied fields change. */
export const validateUpdateFood = (body = {}) => {
  assertShape(body);

  const patch = {};
  if (body.name !== undefined) patch.name = requiredText(body.name, { label: 'name', max: MAX_NAME });
  if (body.foodType !== undefined) patch.foodType = validateEnum(body.foodType, FOOD_TYPES, 'foodType');
  if (body.brand !== undefined) patch.brand = optionalText(body.brand, { label: 'brand', max: MAX_BRAND });
  if (body.notes !== undefined) patch.notes = optionalText(body.notes, { label: 'notes', max: MAX_NOTES });
  if (body.servingUnit !== undefined) patch.servingUnit = validateEnum(body.servingUnit, FOOD_UNITS, 'servingUnit');
  if (body.servingQuantity !== undefined) patch.servingQuantity = validateServingQuantity(body.servingQuantity);
  for (const field of NUTRITION_FIELDS) {
    if (body[field] !== undefined) patch[field] = validateNutrient(field, body[field]);
  }
  if (body.status !== undefined) patch.status = validateEnum(body.status, FOOD_STATUSES, 'status');

  if (Object.keys(patch).length === 0) fail('No editable fields supplied');
  return patch;
};

const SORT_DIRECTIONS = ['asc', 'desc'];

/** The nutrients the Food Database's multi-level sort may order by. */
export const NUTRITION_SORT_METRICS = ['calories', 'protein', 'carbs', 'fat'];
export const MAX_SORT_RULES = 4;

/**
 * `sort=calories:desc,protein:desc,fat:asc` - nutrition sort rules in priority
 * order (the first decides, each later one only breaks the ties left by the
 * ones before it). Metrics come from the allow-list above, never a field name
 * the client chose; each metric at most once; at most four rules.
 */
const parseSortRules = (raw) => {
  // A repeated ?sort= arrives as an array: one list only, so it is refused.
  if (typeof raw !== 'string' || raw.trim() === '') {
    fail('sort must be a comma-separated list of metric:direction, e.g. calories:desc,protein:asc');
  }
  const parts = raw.split(',');
  if (parts.length > MAX_SORT_RULES) fail(`sort accepts at most ${MAX_SORT_RULES} rules`);
  const seen = new Set();
  return parts.map((part, index) => {
    const [metric, direction, ...rest] = part.trim().split(':');
    const label = `sort rule ${index + 1}`;
    if (rest.length > 0 || !metric || !direction) fail(`${label} must be metric:direction`);
    if (!NUTRITION_SORT_METRICS.includes(metric)) {
      fail(`${label}: metric must be one of: ${NUTRITION_SORT_METRICS.join(', ')}`);
    }
    if (!SORT_DIRECTIONS.includes(direction)) fail(`${label}: direction must be one of: ${SORT_DIRECTIONS.join(', ')}`);
    if (seen.has(metric)) fail(`sort uses ${metric} more than once`);
    seen.add(metric);
    return { metric, direction };
  });
};

/**
 * Most food ids one list request may name (`ids=a,b,c`, the app's My
 * Favourites). ponytail: ids travel in the query string - 500 x 25 chars stays
 * under Node's 16 KB header limit; a server-side favourites list if a member
 * ever stars more.
 */
export const MAX_FOOD_IDS = 500;

const OBJECT_ID = /^[a-f\d]{24}$/i;

/** `ids=a,b,c`: distinct, well-formed food ids, at most MAX_FOOD_IDS. */
const parseFoodIds = (raw) => {
  if (typeof raw !== 'string') fail('ids must be one comma-separated list');
  const ids = [...new Set(raw.split(',').map((id) => id.trim()).filter(Boolean))];
  if (ids.some((id) => !OBJECT_ID.test(id))) fail('ids must be food ids');
  if (ids.length > MAX_FOOD_IDS) fail(`ids accepts at most ${MAX_FOOD_IDS} foods`);
  return ids;
};

/**
 * List query. Page size, filters and sort are all validated here, and the sort
 * key is matched against the service's allow-list rather than passed through.
 *
 * `limit`, `sortBy` and `sortOrder` are accepted as aliases of the portal-wide
 * `pageSize`, `sortKey` and `sortDir`, so both spellings work.
 */
export const validateFoodListQuery = (query = {}) => {
  const out = {};

  if (query.page !== undefined) {
    const page = Number.parseInt(query.page, 10);
    if (Number.isNaN(page) || page < 1) fail('page must be a positive integer');
    out.page = page;
  }

  const rawPageSize = query.pageSize ?? query.limit;
  if (rawPageSize !== undefined) {
    const pageSize = Number.parseInt(rawPageSize, 10);
    if (Number.isNaN(pageSize) || pageSize < 1) fail('pageSize must be a positive integer');
    out.pageSize = pageSize;
  }

  if (query.search !== undefined) out.search = String(query.search);
  if (query.ids !== undefined) out.ids = parseFoodIds(query.ids);
  if (query.foodType !== undefined && query.foodType !== '') {
    out.foodType = validateEnum(query.foodType, FOOD_TYPES, 'foodType');
  }
  if (query.unit !== undefined && query.unit !== '') out.unit = validateEnum(query.unit, FOOD_UNITS, 'unit');
  if (query.status !== undefined && query.status !== '') {
    out.status = validateEnum(query.status, FOOD_STATUSES, 'status');
  }

  const rawSortKey = query.sortKey ?? query.sortBy;
  if (rawSortKey !== undefined && rawSortKey !== '') {
    if (!SORT_KEYS.includes(rawSortKey)) fail(`sortKey must be one of: ${SORT_KEYS.join(', ')}`);
    out.sortKey = rawSortKey;
  }
  const rawSortDir = query.sortDir ?? query.sortOrder;
  if (rawSortDir !== undefined && rawSortDir !== '') {
    // Only the two directions; anything else is a 400, never a silent asc.
    out.sortDir = validateEnum(rawSortDir, SORT_DIRECTIONS, 'sortOrder');
  }

  if (query.sort !== undefined) out.sortRules = parseSortRules(query.sort);

  return out;
};

/** The nutrients a member can order the Add Food list by. */
export const ACTIVE_FOOD_SORT_KEYS = ['calories', 'fat', 'carbs', 'protein'];

/**
 * GET /api/foods query: the list query above, with the sort limited to the
 * four nutrients. `sortBy` alone sorts ascending; `sortOrder` without a
 * `sortBy` is rejected (there is nothing for it to order). With neither, the
 * default order (newest first) is unchanged.
 */
export const validateActiveFoodListQuery = (query = {}) => {
  const out = validateFoodListQuery(query);
  if (out.sortKey !== undefined && !ACTIVE_FOOD_SORT_KEYS.includes(out.sortKey)) {
    fail(`sortBy must be one of: ${ACTIVE_FOOD_SORT_KEYS.join(', ')}`);
  }
  if (out.sortDir !== undefined && out.sortKey === undefined) fail('sortOrder needs a sortBy');
  return out;
};
