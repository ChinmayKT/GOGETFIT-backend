import mongoose from 'mongoose';

/** What was shared: one key per sharing feature in the app. */
export const SHARE_CONTENT_TYPES = ['feed', 'talks', 'bodyReport', 'visualStats', 'ambassador', 'coachCard', 'calculator'];
export const SHARE_PLATFORMS = ['android', 'ios'];
/**
 * How one tap on a share button ended. 'shared' is the native sheet's success:
 * on Android an app was picked (nothing proves it was sent), on iOS the action
 * was completed. The Admin Portal shows it as "App selected".
 */
export const SHARE_OUTCOMES = ['notOpened', 'cancelled', 'shared'];
export const SHARE_DESTINATIONS = ['whatsapp', 'instagram', 'facebook', 'copy', 'other'];

/** One share-button tap by a member and what came of it. Append-only. */
const shareEventSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    contentType: { type: String, enum: SHARE_CONTENT_TYPES, required: true },
    /** The shared record (post / talk id, calculator key); the type itself for personal cards. */
    contentId: { type: String, required: true },
    contentTitle: { type: String, default: '' },
    platform: { type: String, enum: SHARE_PLATFORMS, required: true },
    /** 'client' when the member had bought a plan at the time of the share. */
    userType: { type: String, enum: ['user', 'client'], required: true },
    outcome: { type: String, enum: SHARE_OUTCOMES, required: true },
    destination: { type: String, enum: [...SHARE_DESTINATIONS, null], default: null },
    /** The native result as reported (Android package/activity, iOS activity type). */
    target: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

shareEventSchema.index({ createdAt: 1 });
// Account deletion re-keys one member's taps without scanning the collection.
shareEventSchema.index({ userId: 1 }, { name: 'share_event_user' });

export const ShareEvent = mongoose.model('ShareEvent', shareEventSchema);
export default ShareEvent;
