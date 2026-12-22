import {
  createBanner,
  deleteBanner,
  getBannerById,
  listAdminBanners,
  listPublicBanners,
  moveBanner,
  setBannerImage,
  setBannerMedia,
  updateBanner,
} from '../services/banner.service.js';
import { ERROR_CODES, notFound } from '../utils/errors.js';
import {
  validateBannerListQuery,
  validateCreateBanner,
  validateMoveBanner,
  validateUpdateBanner,
} from '../validators/banner.validator.js';

const bannerNotFound = () => notFound(ERROR_CODES.BANNER_NOT_FOUND, 'Banner not found');

/** Wraps a handler so a thrown error reaches the shared error handler. */
const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    next(error);
  }
};

/** GET /api/banners - the live Home carousel, in order. Public and read-only. */
export const getPublicBanners = handle(async (req, res) => {
  res.status(200).json({ success: true, data: { banners: await listPublicBanners() } });
});

/** GET /api/admin/banners?search&status&page&pageSize */
export const getAdminBanners = handle(async (req, res) => {
  res.status(200).json({ success: true, data: await listAdminBanners(validateBannerListQuery(req.query)) });
});

/** GET /api/admin/banners/:id */
export const getAdminBanner = handle(async (req, res) => {
  const banner = await getBannerById(req.params.id);
  if (!banner) throw bannerNotFound();
  res.status(200).json({ success: true, data: { banner } });
});

/** POST /api/admin/banners */
export const postBanner = handle(async (req, res) => {
  const banner = await createBanner(validateCreateBanner(req.body), req.user._id);
  res.status(201).json({ success: true, message: 'Banner created', data: { banner } });
});

/** PATCH /api/admin/banners/:id */
export const patchBanner = handle(async (req, res) => {
  const banner = await updateBanner(req.params.id, validateUpdateBanner(req.body), req.user._id);
  if (!banner) throw bannerNotFound();
  res.status(200).json({ success: true, message: 'Banner updated', data: { banner } });
});

/** DELETE /api/admin/banners/:id - the record and its image file. */
export const removeBanner = handle(async (req, res) => {
  if (!(await deleteBanner(req.params.id))) throw bannerNotFound();
  res.status(200).json({ success: true, message: 'Banner deleted' });
});

/** PUT /api/admin/banners/:id/media?type=image|gif|video - the file as the raw body. */
export const putBannerMedia = handle(async (req, res) => {
  const banner = await setBannerMedia(req.params.id, req.body, req.query.type, req.user._id);
  if (!banner) throw bannerNotFound();
  res.status(200).json({ success: true, message: 'Banner media updated', data: { banner } });
});

/** PUT /api/admin/banners/:id/image - the cropped image as the raw body. */
export const putBannerImage = handle(async (req, res) => {
  const banner = await setBannerImage(req.params.id, req.body, req.user._id);
  if (!banner) throw bannerNotFound();
  res.status(200).json({ success: true, message: 'Banner image updated', data: { banner } });
});

/** POST /api/admin/banners/:id/move { position } - drag-and-drop reordering */
export const postMoveBanner = handle(async (req, res) => {
  const banner = await moveBanner(req.params.id, validateMoveBanner(req.body), req.user._id);
  if (!banner) throw bannerNotFound();
  res.status(200).json({ success: true, message: 'Banner moved', data: { banner } });
});
