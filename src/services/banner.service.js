import mongoose from 'mongoose';

import env from '../config/env.js';
import logger from '../config/logger.js';
import Banner, { BANNER_TARGET_KIND } from '../models/banner.model.js';
import Coach from '../models/coach.model.js';
import { TalkVideo } from '../models/talks.models.js';
import { calendarDay } from '../utils/coupon-status.js';
import { ERROR_CODES, badRequest } from '../utils/errors.js';
import { assertValidImage } from '../utils/image.js';
import { assertBannerConsistent } from '../validators/banner.validator.js';
import { escapeRegex } from './enrolled-client.service.js';
import { bannerImageFolder, getStorage } from './storage/index.js';

/**
 * Home carousel banners. A banner is live when it is enabled, has an image,
 * and is either always visible or today (a calendar day in the business
 * timezone) is between its start and end days, both inclusive - the same rule
 * coupons use, so a banner ending on the 10th shows until midnight India time.
 * A banner without isAlwaysVisible (saved before it existed) is a date range.
 */

const day = (date) => (date ? new Date(date).toISOString().slice(0, 10) : null);
const iso = (date) => (date ? new Date(date).toISOString() : null);
const ORDER = { displayOrder: 1, createdAt: 1, _id: 1 };

const liveFilter = () => {
  const today = calendarDay();
  return {
    isActive: true,
    'image.url': { $type: 'string' },
    $or: [{ isAlwaysVisible: true }, { startDate: { $lte: today }, endDate: { $gte: today } }],
  };
};

const isLive = (doc) => {
  const today = calendarDay().getTime();
  const inDates = doc.isAlwaysVisible || (doc.startDate?.getTime() <= today && today <= doc.endDate?.getTime());
  return Boolean(doc.isActive && doc.image?.url && inDates);
};

/** What the app reads: the image and where a tap goes. Never the admin name or audit fields. */
export const toPublicBanner = (doc) => ({
  id: String(doc._id),
  imageUrl: doc.image.url,
  destination: doc.destination,
  targetId: doc.targetId ? String(doc.targetId) : null,
});

export const toAdminBanner = (doc) => ({
  id: String(doc._id),
  name: doc.name,
  imageUrl: doc.image?.url ?? null,
  isActive: doc.isActive,
  isAlwaysVisible: Boolean(doc.isAlwaysVisible),
  isLive: isLive(doc),
  startDate: day(doc.startDate),
  endDate: day(doc.endDate),
  displayOrder: doc.displayOrder,
  destination: doc.destination,
  targetId: doc.targetId ? String(doc.targetId) : null,
  createdBy: doc.createdBy ? String(doc.createdBy) : null,
  updatedBy: doc.updatedBy ? String(doc.updatedBy) : null,
  createdAt: iso(doc.createdAt),
  updatedAt: iso(doc.updatedAt),
});

/** The chosen coach must be active and the chosen talk published, or the banner would lead nowhere. */
const assertTargetExists = async (destination, targetId) => {
  const kind = BANNER_TARGET_KIND[destination];
  if (!kind || !targetId) return;
  const found = kind === 'coach'
    ? await Coach.exists({ _id: targetId, status: 'active' })
    : await TalkVideo.exists({ _id: targetId, status: 'published' });
  if (!found) {
    throw badRequest(ERROR_CODES.VALIDATION_ERROR, kind === 'coach' ? 'Choose an active coach' : 'Choose a published talk');
  }
};

export const listPublicBanners = async () =>
  (await Banner.find(liveFilter()).sort(ORDER).lean()).map(toPublicBanner);

export const listAdminBanners = async ({ search, status, page, pageSize }) => {
  const match = {};
  if (search) match.name = new RegExp(escapeRegex(search), 'i');
  if (status) match.isActive = status === 'active';
  const [rows, total] = await Promise.all([
    Banner.find(match).sort(ORDER).skip((page - 1) * pageSize).limit(pageSize).lean(),
    Banner.countDocuments(match),
  ]);
  return {
    banners: rows.map(toAdminBanner),
    pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
  };
};

export const getBannerById = async (id) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const doc = await Banner.findById(id).lean();
  return doc ? toAdminBanner(doc) : null;
};

/** Saved without an image; the image is its own upload (it stays off the app until it has one). */
export const createBanner = async (input, adminId) => {
  await assertTargetExists(input.destination, input.targetId);
  const doc = await Banner.create({ ...input, createdBy: adminId, updatedBy: adminId });
  return toAdminBanner(doc.toObject());
};

export const updateBanner = async (id, patch, adminId) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const current = await Banner.findById(id).lean();
  if (!current) return null;

  // A new destination without a new target drops the old target rather than keeping a stray id.
  const next = { ...patch };
  if (patch.destination !== undefined && patch.targetId === undefined) next.targetId = null;
  // Switching to always visible drops the old dates; switching back needs new ones.
  if (patch.isAlwaysVisible === true) {
    next.startDate = next.startDate ?? null;
    next.endDate = next.endDate ?? null;
  }
  const merged = { ...current, ...next };
  assertBannerConsistent(merged);
  if (next.destination !== undefined || next.targetId !== undefined) {
    await assertTargetExists(merged.destination, merged.targetId);
  }

  const doc = await Banner.findByIdAndUpdate(
    id,
    { $set: { ...next, updatedBy: adminId } },
    { new: true, runValidators: true },
  ).lean();
  return doc ? toAdminBanner(doc) : null;
};

const discard = async (image) => {
  if (!image?.url) return;
  await getStorage()
    .remove(image.url)
    .catch((error) => logger.warn(`Could not remove a banner image: ${error.message}`));
};

/** Deletes the record first, then its file - a failed file removal never leaves a banner without its image. */
export const deleteBanner = async (id) => {
  if (!mongoose.isValidObjectId(id)) return false;
  const doc = await Banner.findByIdAndDelete(id).lean();
  if (!doc) return false;
  await discard(doc.image);
  return true;
};

/** Same lifecycle as a plan cover: validate, store, swap atomically, then drop the old file. */
export const setBannerImage = async (id, buffer, adminId) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const type = assertValidImage(buffer, { maxBytes: env.storage.maxUploadBytes });
  if (!(await Banner.exists({ _id: id }))) return null;

  const storage = getStorage();
  const url = await storage.save(buffer, { folder: bannerImageFolder(id), extension: type.extension });
  const image = { url, storageKey: storage.keyFor(url) };

  const before = await Banner.findByIdAndUpdate(id, { $set: { image, updatedBy: adminId } }, { new: false }).lean();
  if (!before) {
    await discard(image);
    return null;
  }
  if (before.image?.url && before.image.url !== url) await discard(before.image);
  return getBannerById(id);
};

/**
 * Moves a banner to a 1-based position in carousel order (past the end means
 * last) and renumbers every banner 1..n, which also settles duplicate orders.
 * The transaction writes every banner, so two admins reordering at once
 * conflict and one retries on the other's result instead of interleaving.
 * ponytail: rewrites every banner on each move - fine for a carousel's
 * handful of banners; a large list would want a sparse-order scheme instead.
 */
export const moveBanner = async (id, position, adminId) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const session = await mongoose.startSession();
  let found = false;
  try {
    await session.withTransaction(async () => {
      const all = await Banner.find({}, { _id: 1 }).sort(ORDER).session(session).lean();
      const at = all.findIndex((b) => String(b._id) === String(id));
      found = at !== -1;
      if (!found) return;
      const [moved] = all.splice(at, 1);
      all.splice(Math.min(position, all.length + 1) - 1, 0, moved);
      await Banner.bulkWrite(
        all.map((b, i) => ({
          updateOne: {
            filter: { _id: b._id },
            update: { $set: { displayOrder: i + 1, ...(b === moved ? { updatedBy: adminId } : {}) } },
          },
        })),
        { session },
      );
    });
  } finally {
    await session.endSession();
  }
  return found ? getBannerById(id) : null;
};
