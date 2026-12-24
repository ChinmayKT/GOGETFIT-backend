import path from 'node:path';

import env from '../../config/env.js';
import LocalStorageDriver from './local.driver.js';

/**
 * The storage integration point.
 *
 * Every caller depends on this module rather than on a concrete driver, so
 * adding object storage later is a new driver plus a branch here. The project
 * currently ships only the local-filesystem driver.
 */
let driver = null;

export const getStorage = () => {
  if (driver) return driver;

  switch (env.storage.driver) {
    case 'local':
      driver = new LocalStorageDriver({
        rootDirectory: path.resolve(env.storage.localRoot),
        publicBaseUrl: env.storage.publicBaseUrl,
        publicPath: env.storage.publicPath,
      });
      break;
    default:
      throw new Error(
        `Unknown STORAGE_DRIVER "${env.storage.driver}". Supported: local.`,
      );
  }

  return driver;
};

/** Test seam: forces the next getStorage() to rebuild from the current env. */
export const resetStorage = () => {
  driver = null;
};

export const PROFILE_PICTURE_FOLDER = 'profile';

/**
 * Coach pictures live in a folder per coach and per slot. Stored filenames are
 * content hashes, so a shared folder would let two owners end up pointing at the
 * same file - and deleting one owner's picture would delete the other's. Keeping
 * each coach slot in its own folder makes the coach's profile picture, the coach's
 * cover and the user's own avatar three files that can never collide.
 */
export const coachImageFolder = (coachId, slot) => `coaches/${coachId}/${slot}`;

/** A coach's certificate files, beside (never inside) their picture folders. */
export const coachCertificationFolder = (coachId) => `coaches/${coachId}/certifications`;

/** A GoGetFit Plan's cover image: its own folder per plan, for the same reason. */
export const planImageFolder = (planId) => `gogetfit-plans/${planId}/cover`;

/**
 * A workout's media: its own folder per workout and per slot, so the video and
 * the thumbnail can never collide and removing one never touches the other.
 */
export const workoutVideoFolder = (workoutId) => `workouts/${workoutId}/video`;
export const workoutThumbnailFolder = (workoutId) => `workouts/${workoutId}/thumbnail`;

/** An Introductory Video's media: its own folder per lesson and slot, like a workout's. */
export const introVideoVideoFolder = (id) => `intro-videos/${id}/video`;
export const introVideoThumbnailFolder = (id) => `intro-videos/${id}/thumbnail`;

/** A Home banner's image: its own folder per banner. */
export const bannerImageFolder = (bannerId) => `banners/${bannerId}`;

/** An App Announcement's image. */
export const announcementImageFolder = (announcementId) => `announcements/${announcementId}`;

/** A food's picture: its own folder per food, so two foods never share a file. */
export const foodImageFolder = (foodId) => `foods/${foodId}`;

/**
 * A member's Body Metrics media: a folder per enrollment and slot, so the three
 * photos and the video never collide and nothing is shared between cycles.
 */
export const bodyMetricsMediaFolder = (enrollmentId, slot) => `body-metrics/${enrollmentId}/${slot}`;

/**
 * A member's Weekly Update media: a folder per member, report date and slot,
 * so a stored key says whose and which week it is, and no two updates (or
 * slots) ever share a file.
 */
export const weeklyUpdateMediaFolder = (clientId, reportDate, slot) => `weekly-updates/${clientId}/${reportDate}/${slot}`;

/**
 * A meal's photo in a member's food log: a folder per member, business day
 * and meal, so a stored key itself says whose, which day and which meal it
 * is - which is what a submission's image reference is checked against.
 */
export const foodLogMealImageFolder = (clientId, logDate, meal) => `food-logs/${clientId}/${logDate}/meal-${meal}`;

/** A Talk's own files (the admin's thumbnail), one folder per talk and slot. */
export const talkMediaFolder = (talkId, slot) => `talks/${talkId}/${slot}`;

/** One Feed post's media slot, e.g. `posts/<postId>/media-0` or `.../media-0-thumbnail`. */
export const postMediaFolder = (postId, slot) => `posts/${postId}/${slot}`;
