import mongoose from 'mongoose';

/**
 * App Announcements: a full-screen card the app shows on open (an offer, an
 * update prompt, a maintenance notice, a new feature). The admin writes it in
 * the portal; the server alone decides who sees it and how often.
 *
 * Three collections:
 *   announcements             the card itself (state stored, status derived)
 *   announcement_user_states  one row per member and announcement: what the
 *                             frequency rules read (seen, day, session, ack)
 *   announcement_events       append-only interactions, for analytics
 */

export const ANNOUNCEMENT_TYPES = ['offer', 'update', 'maintenance', 'feature'];
export const ANNOUNCEMENT_BADGE_COLORS = ['orange', 'blue', 'green', 'purple', 'red', 'grey'];
export const ANNOUNCEMENT_BUTTON_LAYOUTS = ['one', 'two'];
export const ANNOUNCEMENT_PRIMARY_ACTIONS = ['offerScreen', 'appScreen', 'website', 'storeByPlatform', 'dismiss'];
export const ANNOUNCEMENT_SECONDARY_ACTIONS = ['dismiss', 'appScreen', 'website', 'none'];
export const ANNOUNCEMENT_AUDIENCES = ['all', 'android', 'ios'];
export const ANNOUNCEMENT_FREQUENCIES = ['oncePerUser', 'oncePerDay', 'everyOpen', 'untilAcknowledged', 'oncePerSession'];
export const ANNOUNCEMENT_PRIORITIES = ['normal', 'important', 'critical'];
/** Stored. The status shown in the portal (scheduled / active / expired ...) is derived at read time. */
export const ANNOUNCEMENT_STATES = ['draft', 'published', 'paused'];
export const ANNOUNCEMENT_STATUSES = ['draft', 'scheduled', 'active', 'paused', 'expired'];
/**
 * absolute: [startsAt, endsAt) is one moment for everyone (the original mode).
 * localTime: localWindow is read in each member's own zone; startsAt / endsAt
 * are then the server-derived worldwide envelope (see announcement-rules.js).
 */
export const ANNOUNCEMENT_SCHEDULE_MODES = ['absolute', 'localTime'];
export const ANNOUNCEMENT_TIMEZONES = ['Asia/Kolkata', 'Asia/Dubai', 'Europe/London', 'America/New_York', 'America/Los_Angeles', 'UTC'];
/**
 * Where "Open Offer / Plan Screen" leads: every coach (the app's coach list),
 * or one coach's profile - `coach` needs targetId, an active coach. Plans are
 * bought from a coach, so both end at that coach's plans.
 */
export const OFFER_SCREEN_TARGETS = ['allCoaches', 'coach'];
export const ANNOUNCEMENT_EVENT_TYPES = ['impression', 'dismiss', 'acknowledge', 'primaryClick', 'secondaryClick', 'navigationFailed'];

/**
 * Which buttons each type may carry (server-enforced, drafts included).
 * Secondary applies only with two buttons; with one it is saved as the first
 * allowed secondary with no target.
 */
export const ANNOUNCEMENT_ACTION_MATRIX = {
  offer: { primary: ['offerScreen', 'website'], secondary: ['dismiss', 'website'] },
  update: { primary: ['storeByPlatform'], secondary: ['dismiss'] },
  maintenance: { primary: ['dismiss'], secondary: ['none'] },
  feature: { primary: ['dismiss', 'appScreen'], secondary: ['dismiss', 'appScreen', 'website'] },
};

export const ANNOUNCEMENT_LIMITS = { name: 80, badgeLabel: 24, title: 60, message: 250, primaryText: 24, secondaryText: 24 };

const imageSchema = new mongoose.Schema(
  { url: { type: String, required: true }, storageKey: { type: String, default: null } },
  { _id: false },
);

const actionSchema = new mongoose.Schema(
  {
    type: { type: String, required: true },
    target: { type: String, default: '' },
    /** storeByPlatform only: the Play Store link (target is the App Store link). */
    altTarget: { type: String, default: '' },
    /** appScreen only: the coach (coachProfile) or talk (talks) to open. */
    targetId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { _id: false },
);

/** A daily wall-clock window over a day range, read in the member's zone. */
const localWindowSchema = new mongoose.Schema(
  {
    /** yyyy-mm-dd, inclusive. */
    startDay: { type: String, required: true },
    endDay: { type: String, required: true },
    /** HH:mm; startTime inclusive, endTime exclusive, endTime after startTime (same day). */
    startTime: { type: String, required: true },
    endTime: { type: String, required: true },
  },
  { _id: false },
);

const announcementSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: ANNOUNCEMENT_LIMITS.name },
    type: { type: String, enum: ANNOUNCEMENT_TYPES, required: true },
    badgeLabel: { type: String, default: '' },
    badgeColor: { type: String, enum: ANNOUNCEMENT_BADGE_COLORS, default: 'blue' },
    title: { type: String, default: '' },
    message: { type: String, default: '' },
    image: { type: imageSchema, default: null },
    buttonLayout: { type: String, enum: ANNOUNCEMENT_BUTTON_LAYOUTS, default: 'one' },
    primaryText: { type: String, default: '' },
    primaryAction: { type: actionSchema, required: true },
    secondaryText: { type: String, default: '' },
    secondaryAction: { type: actionSchema, required: true },
    audience: { type: String, enum: ANNOUNCEMENT_AUDIENCES, default: 'all' },
    frequency: { type: String, enum: ANNOUNCEMENT_FREQUENCIES, default: 'oncePerUser' },
    scheduleMode: { type: String, enum: ANNOUNCEMENT_SCHEDULE_MODES, default: 'absolute' },
    /** localTime only (null otherwise); required to publish a localTime announcement. */
    localWindow: { type: localWindowSchema, default: null },
    /**
     * UTC instants; startsAt inclusive, endsAt exclusive. Both required once
     * published. For localTime they are derived from localWindow (the outer
     * envelope: opens first at UTC+14, closes last at UTC-12).
     */
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    /** The calendar the schedule is read in (oncePerDay days, the portal's date filter). */
    timezone: { type: String, enum: ANNOUNCEMENT_TIMEZONES, default: 'Asia/Kolkata' },
    priority: { type: String, enum: ANNOUNCEMENT_PRIORITIES, default: 'normal' },
    state: { type: String, enum: ANNOUNCEMENT_STATES, default: 'draft' },
    /** Bumped on every content edit, so the app can tell a changed card from the one it cached. */
    revision: { type: Number, default: 1 },
    publishedAt: { type: Date, default: null },
    /**
     * Running totals for the portal list, bumped as each new event is recorded
     * (never for a repeated eventId): seen = members with an impression,
     * clicks = primary + secondary. The analytics endpoint recounts from the
     * events; these only keep the list O(page) instead of O(events).
     */
    stats: {
      seen: { type: Number, default: 0 },
      impressions: { type: Number, default: 0 },
      clicks: { type: Number, default: 0 },
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, immutable: true },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, versionKey: false, collection: 'announcements' },
);

// The app read (published, in its window) and the portal's status counts.
// endsAt before startsAt: "endsAt > now" is the selective bound (ended history
// only grows), so the live read never walks past announcements.
announcementSchema.index({ state: 1, endsAt: 1, startsAt: 1 }, { name: 'announcement_state_window' });
// The portal list, newest edit first (_id breaks ties, so pages never overlap).
announcementSchema.index({ updatedAt: -1, _id: -1 }, { name: 'announcement_updated' });

/** One member's history with one announcement: what the frequency rules read. */
const userStateSchema = new mongoose.Schema(
  {
    announcementId: { type: mongoose.Schema.Types.ObjectId, ref: 'Announcement', required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    firstSeenAt: { type: Date, default: null },
    lastSeenAt: { type: Date, default: null },
    /**
     * yyyy-mm-dd of the last impression (or tap): in the announcement's
     * timezone, or the member's own for a localTime announcement.
     */
    lastSeenDay: { type: String, default: null },
    lastSessionId: { type: String, default: null },
    impressions: { type: Number, default: 0 },
    acknowledgedAt: { type: Date, default: null },
    dismissedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false, collection: 'announcement_user_states' },
);

userStateSchema.index({ announcementId: 1, userId: 1 }, { unique: true, name: 'announcement_user_unique' });
// Eligibility: { userId, announcementId: { $in: candidates } }.
userStateSchema.index({ userId: 1, announcementId: 1 }, { name: 'announcement_state_by_user' });

/** One interaction, append-only. Kept when the announcement is deleted (analytics history). */
const eventSchema = new mongoose.Schema(
  {
    announcementId: { type: mongoose.Schema.Types.ObjectId, ref: 'Announcement', required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ANNOUNCEMENT_EVENT_TYPES, required: true },
    platform: { type: String, enum: ['android', 'ios', null], default: null },
    sessionId: { type: String, required: true },
    /** The app's uuid for this event: a retried request is recorded once. */
    eventId: { type: String, required: true },
    createdAt: { type: Date, required: true },
  },
  { versionKey: false, collection: 'announcement_events' },
);

eventSchema.index({ userId: 1, eventId: 1 }, { unique: true, name: 'announcement_event_unique' });
eventSchema.index({ announcementId: 1, createdAt: 1 }, { name: 'announcement_event_time' });

export const Announcement = mongoose.model('Announcement', announcementSchema);
export const AnnouncementUserState = mongoose.model('AnnouncementUserState', userStateSchema);
export const AnnouncementEvent = mongoose.model('AnnouncementEvent', eventSchema);
export default Announcement;
