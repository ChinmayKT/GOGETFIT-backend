/**
 * THE Weekly Update definition - the backend's mirror of the app's form
 * (lib/features/body_metrics/domain/body_metric.dart, Weekly Update mode).
 *
 * Nine measurements, all required, stored as numbers under their API names;
 * `appKey` is the app's id for the same field. min / max describe the usual
 * range only. The circumference measurements marked rangeChecked must be
 * 0-200 cm (constants/measurement-limits.js); weight has no range limit.
 * Gender, age and height are NOT inputs: they are snapshotted from the
 * member's questionnaire / profile when the update is submitted.
 *
 * Media: three required photos and one optional video, stored by reference.
 */

export const WEEKLY_MEASUREMENTS = [
  { key: 'weightKg', appKey: 'weight', label: 'Weight', unit: 'kg', min: 30, max: 250 },
  { key: 'neckCm', appKey: 'neck', label: 'Neck', unit: 'cm', rangeChecked: true, min: 25, max: 60 },
  { key: 'chestCm', appKey: 'chest', label: 'Chest', unit: 'cm', rangeChecked: true, min: 60, max: 160 },
  { key: 'rightArmFlexedCm', appKey: 'rightArm', label: 'Right Arm (Flexed)', unit: 'cm', rangeChecked: true, min: 15, max: 60 },
  { key: 'leftArmFlexedCm', appKey: 'leftArm', label: 'Left Arm (Flexed)', unit: 'cm', rangeChecked: true, min: 15, max: 60 },
  { key: 'waistCm', appKey: 'waist', label: 'Waist', unit: 'cm', rangeChecked: true, min: 50, max: 160 },
  { key: 'hipsCm', appKey: 'hips', label: 'Hips', unit: 'cm', rangeChecked: true, min: 60, max: 170 },
  { key: 'rightThighCm', appKey: 'rightThigh', label: 'Right Thigh', unit: 'cm', rangeChecked: true, min: 30, max: 90 },
  { key: 'leftThighCm', appKey: 'leftThigh', label: 'Left Thigh', unit: 'cm', rangeChecked: true, min: 30, max: 90 },
];

export const WEEKLY_MEASUREMENT_KEYS = WEEKLY_MEASUREMENTS.map((m) => m.key);
export const WEEKLY_MEASUREMENT_BY_KEY = new Map(WEEKLY_MEASUREMENTS.map((m) => [m.key, m]));

/** Upload slot (the app's name) → where the reference is kept on the record. */
export const WEEKLY_MEDIA_FIELDS = { front: 'frontPhoto', side: 'sidePhoto', back: 'backPhoto', video: 'video' };
export const WEEKLY_MEDIA_SLOTS = Object.keys(WEEKLY_MEDIA_FIELDS);
export const WEEKLY_REQUIRED_PHOTO_SLOTS = ['front', 'side', 'back'];
export const WEEKLY_VIDEO_SLOT = 'video';

/** A Weekly Update's progress video may be at most 30 MB (the app checks it first). */
export const WEEKLY_VIDEO_MAX_BYTES = 30 * 1024 * 1024;

export default {
  WEEKLY_MEASUREMENTS,
  WEEKLY_MEASUREMENT_KEYS,
  WEEKLY_MEASUREMENT_BY_KEY,
  WEEKLY_MEDIA_FIELDS,
  WEEKLY_MEDIA_SLOTS,
  WEEKLY_REQUIRED_PHOTO_SLOTS,
  WEEKLY_VIDEO_SLOT,
};
