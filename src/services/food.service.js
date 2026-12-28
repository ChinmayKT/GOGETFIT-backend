import mongoose from 'mongoose';

import Food from '../models/food.model.js';
import { pageMeta, pageParams } from '../utils/pagination.js';

/**
 * The Food master: reads and writes for the admin Food Database screens.
 *
 * Every list is paginated, filtered and sorted in MongoDB - the collection holds
 * ~1000 documents today and the browser never receives more than one page.
 *
 * A migrated food and one added in the portal are the same kind of document.
 * The only difference is the `legacy` block, which this service exposes as
 * read-only metadata and never writes, never edits and never removes.
 */

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Sort keys the portal may request, mapped to real document paths. A key that
 * is not in here never reaches MongoDB - the request parameter is matched
 * against this table, not interpolated into the sort.
 */
const SORTABLE = {
  name: 'name',
  foodType: 'foodType',
  brand: 'brand',
  calories: 'calories',
  protein: 'protein',
  carbs: 'carbs',
  fat: 'fat',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
  legacyFoodId: 'legacy.foodId',
};

export const SORT_KEYS = Object.keys(SORTABLE);

const iso = (date) => (date ? new Date(date).toISOString() : null);

const toImageRef = (image) => (image?.url ? { url: image.url, storageKey: image.storageKey ?? null } : null);

/** The flat business fields that replaced the nested `serving` / `nutrition` objects. */
export const FOOD_MEASURE_FIELDS = ['servingUnit', 'servingQuantity', 'calories', 'fat', 'carbs', 'protein'];

/** Allow-listed list row: what the Food Database table shows, and nothing more. */
export const toFoodRow = (doc) => ({
  id: String(doc._id),
  name: doc.name ?? null,
  foodType: doc.foodType ?? null,
  brand: doc.brand ?? null,
  servingUnit: doc.servingUnit ?? null,
  servingQuantity: doc.servingQuantity ?? null,
  calories: doc.calories ?? null,
  fat: doc.fat ?? null,
  carbs: doc.carbs ?? null,
  protein: doc.protein ?? null,
  /** The form's free-text "Comments", shown under the food's name in the app. */
  notes: doc.notes ?? null,
  image: toImageRef(doc.image),
  status: doc.status ?? null,
  /** Secondary admin metadata; null for a food added in the portal. */
  legacyFoodId: doc.legacy?.foodId ?? null,
  createdAt: iso(doc.createdAt),
  updatedAt: iso(doc.updatedAt),
});

/** Full food for the detail / edit screen. */
export const toFoodDetail = (doc) => ({
  ...toFoodRow(doc),
  deletedAt: iso(doc.deletedAt),
  legacy:
    doc.legacy?.foodId != null ? { source: doc.legacy.source ?? null, foodId: doc.legacy.foodId } : null,
  migration: doc.migration?.runId
    ? { runId: doc.migration.runId, migratedAt: iso(doc.migration.migratedAt), version: doc.migration.version ?? null }
    : null,
});

export const buildFoodFilter = ({ search, foodType, unit, status, ids } = {}) => {
  // Archived foods stay out of the default list; diet plans and logs still
  // resolve them by id, which is why they are never deleted.
  const filter = { status: status ?? 'active' };
  // A known set of foods (the app's My Favourites): still searched, filtered,
  // sorted and paged here like any other list.
  if (ids) filter._id = { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) };
  if (foodType) filter.foodType = foodType;
  if (unit) filter.servingUnit = unit;

  // Every word of the search must appear somewhere in the food's text - its
  // name (brackets included), brand or comments - in any order, as part of a
  // word ("prot" finds "protein"), case-insensitively. Matched in MongoDB
  // across the whole collection, never against the page already loaded.
  const words = foodSearchWords(search);
  if (words.length > 0) {
    filter.$and = words.map((word) => {
      const pattern = new RegExp(escapeRegex(word), 'i');
      return { $or: SEARCHABLE_FOOD_FIELDS.map((field) => ({ [field]: pattern })) };
    });
  }
  return filter;
};

/** The food text a search looks in: name (with its brackets), brand, comments. */
export const SEARCHABLE_FOOD_FIELDS = ['name', 'brand', 'notes'];

/**
 * A search's words: lower-cased, split on anything that is not a letter (with
 * its combining marks - Devanagari vowel signs) or a digit, so "Paneer (Low-Fat)" and "  paneer   low fat " are the same three
 * words. Punctuation alone is no search. The app's test fake mirrors it
 * (test/features/food/food_search.dart).
 * ponytail: capped at 8 words - each is a regex over three fields, unindexed;
 * fine for a ~1k-food catalogue, a text index if it grows by orders.
 */
export const foodSearchWords = (search) =>
  String(search ?? '')
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 8);

/**
 * Multi-level nutrition sort, in MongoDB, before paging: one compound $sort
 * whose keys are the rules in priority order, so a later rule only orders
 * foods every earlier rule left tied. Values are compared as stored (one
 * serving, never rescaled). A food missing a value sorts after every food
 * that has one, in either direction - each metric is preceded by a 0/1
 * "missing" key. After the rules: the list's own sort (newest first by default),
 * unless it is one of the rule metrics, then _id, so equal foods keep one
 * fixed order across pages.
 */
const nutritionSortPipeline = (filter, rules, { sortField, sortDir, skip, limit }) => {
  const missing = {};
  const sort = {};
  for (const { metric, direction } of rules) {
    const flag = `_missing_${metric}`;
    missing[flag] = { $cond: [{ $isNumber: `$${metric}` }, 0, 1] };
    sort[flag] = 1;
    sort[metric] = direction === 'desc' ? -1 : 1;
  }
  // Never re-set a rule's key: that would overwrite its direction.
  if (!(sortField in sort)) sort[sortField] = sortDir;
  sort._id = 1;
  return [{ $match: filter }, { $addFields: missing }, { $sort: sort }, { $skip: skip }, { $limit: limit }];
};

/** One page of foods: always 25 (pageParams), whatever size was asked. Default order is newest first. */
export const listFoods = async (params = {}) => {
  const { page, pageSize, skip } = pageParams(params);

  // No sort asked: newest first, so a food just added is at the top - except
  // an ids list (the app's My Favourites), which has always read A to Z.
  const byName = !params.sortKey && Boolean(params.ids);
  const sortField = SORTABLE[params.sortKey] ?? (byName ? SORTABLE.name : SORTABLE.createdAt);
  const sortDir = params.sortDir ? (params.sortDir === 'desc' ? -1 : 1) : params.sortKey || byName ? 1 : -1;

  const filter = buildFoodFilter(params);
  const rules = params.sortRules ?? [];
  const [docs, total] = await Promise.all([
    rules.length > 0
      ? Food.aggregate(nutritionSortPipeline(filter, rules, { sortField, sortDir, skip, limit: pageSize }))
      : Food.find(filter)
          // _id breaks ties, so paging is stable even where the sort field repeats
          // (the 960 migrated foods share a migration timestamp).
          .sort({ [sortField]: sortDir, _id: sortDir })
          .skip(skip)
          .limit(pageSize)
          .lean(),
    Food.countDocuments(filter),
  ]);

  return { rows: docs.map(toFoodRow), ...pageMeta(page, pageSize, total) };
};

export const getFoodById = async (id) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const doc = await Food.findById(id).lean();
  return doc ? toFoodDetail(doc) : null;
};

/**
 * A new food. It gets no legacy block: only a migrated food has one, and
 * inventing one would make a portal food indistinguishable from legacy data.
 */
export const createFood = async (input, adminId) => {
  const created = await Food.create({
    name: input.name,
    foodType: input.foodType,
    brand: input.brand ?? null,
    servingUnit: input.servingUnit,
    servingQuantity: input.servingQuantity,
    calories: input.calories,
    fat: input.fat,
    carbs: input.carbs,
    protein: input.protein,
    notes: input.notes ?? null,
    status: input.status ?? 'active',
    createdBy: adminId,
    updatedBy: adminId,
  });
  return toFoodDetail(created.toObject());
};

/**
 * Controlled update: each supplied field is $set by its own path, so `legacy`,
 * `migration`, `createdAt` and `createdBy` survive untouched. The validator
 * already refuses a body that mentions them; this is the second guarantee -
 * nothing outside this list can be written even if one slipped through.
 */
export const updateFood = async (id, patch, adminId) => {
  if (!mongoose.isValidObjectId(id)) return null;

  const current = await Food.findById(id).lean();
  if (!current) return null;

  const update = { updatedBy: adminId };
  for (const key of ['name', 'foodType', 'brand', 'notes', ...FOOD_MEASURE_FIELDS]) {
    if (patch[key] !== undefined) update[key] = patch[key];
  }

  if (patch.status !== undefined) {
    update.status = patch.status;
    if (patch.status === 'active') {
      update.deletedAt = null;
      update.deletedBy = null;
    } else if (current.status !== 'archived') {
      update.deletedAt = new Date();
      update.deletedBy = adminId;
    }
  }

  const doc = await Food.findByIdAndUpdate(id, { $set: update }, { new: true, runValidators: true }).lean();
  return doc ? toFoodDetail(doc) : null;
};

/**
 * "Delete" archives. Diet plans and food logs reference foods by id, and the
 * 960 migrated foods are verified legacy data - removing a document would
 * destroy history that cannot be recovered. Reversible with { status: "active" }.
 */
export const archiveFood = async (id, adminId) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const doc = await Food.findByIdAndUpdate(
    id,
    { $set: { status: 'archived', deletedAt: new Date(), deletedBy: adminId, updatedBy: adminId } },
    { new: true },
  ).lean();
  return doc ? toFoodDetail(doc) : null;
};
