import mongoose from 'mongoose';

export const BANNER_NAME_MAX = 100;

/**
 * Where a tapped banner takes the member. A fixed list: a banner never carries
 * a URL, so the app can only ever open one of its own screens.
 */
export const BANNER_DESTINATIONS = ['coachList', 'coachProfile', 'results', 'talks', 'g21d', 'g12c', 'store', 'none'];

/** The destinations that can open one specific record, and which collection it lives in. */
export const BANNER_TARGET_KIND = { coachProfile: 'coach', talks: 'talk' };

/**
 * Which of those must name a record. Talks without one opens the Talks screen;
 * with one it opens that video.
 */
export const BANNER_TARGET_REQUIRED = ['coachProfile'];

/**
 * What the banner shows. Saved before media types existed = 'image'. The file
 * itself stays in `image` (url + storageKey) whatever its type.
 */
export const BANNER_MEDIA_TYPES = ['image', 'gif', 'video'];

/** A video banner plays 3 to 5 seconds, looped. */
export const BANNER_VIDEO_SECONDS = { min: 3, max: 5 };

const imageSchema = new mongoose.Schema(
  { url: { type: String, required: true }, storageKey: { type: String, default: null } },
  { _id: false },
);

/**
 * One Home carousel banner. The name is for admins only - members see the image.
 * An always-visible banner shows whenever it is active and has no dates.
 * Otherwise startDate/endDate are calendar days stored at UTC midnight, both
 * inclusive, judged against today in the business timezone (the coupon rule).
 * Banners saved before isAlwaysVisible existed have no such field: date range.
 */
const bannerSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: BANNER_NAME_MAX },
    image: { type: imageSchema, default: null },
    mediaType: { type: String, enum: BANNER_MEDIA_TYPES, default: 'image' },
    /** A video's length, from its own header; null for images and GIFs. */
    mediaDurationSeconds: { type: Number, default: null },
    isActive: { type: Boolean, required: true, default: true },
    isAlwaysVisible: { type: Boolean, default: false },
    startDate: { type: Date, default: null },
    endDate: { type: Date, default: null },
    displayOrder: { type: Number, required: true, min: 1 },
    destination: { type: String, required: true, enum: BANNER_DESTINATIONS },
    targetId: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, immutable: true },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, versionKey: false, collection: 'banners' },
);

// The public read: enabled banners in their window, in carousel order.
bannerSchema.index({ isActive: 1, startDate: 1, endDate: 1, displayOrder: 1 }, { name: 'banner_live_order' });
bannerSchema.index({ displayOrder: 1, createdAt: 1 }, { name: 'banner_order' });

export const Banner = mongoose.model('Banner', bannerSchema);
export default Banner;
