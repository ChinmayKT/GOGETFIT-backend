import { headerPlatformOf } from '../services/app-activity.service.js';
import { DEFAULT_USER_TIMEZONE } from '../utils/user-timezone.js';
import {
  announcementAnalytics,
  createAnnouncement,
  deleteAnnouncement,
  duplicateAnnouncement,
  getAnnouncementById,
  listActiveAnnouncements,
  listAdminAnnouncements,
  pauseAnnouncement,
  publishAnnouncement,
  recordAnnouncementEvent,
  removeAnnouncementImage,
  resumeAnnouncement,
  setAnnouncementImage,
  updateAnnouncement,
} from '../services/announcement.service.js';
import {
  parseAnnouncementBody,
  validateActiveQuery,
  validateAnalyticsQuery,
  validateAnnouncementEvent,
  validateAnnouncementListQuery,
} from '../validators/announcement.validator.js';

/** Wraps a handler so a thrown error reaches the shared error handler. */
const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    next(error);
  }
};

const ok = (res, data, status = 200, message) =>
  res.status(status).json({ success: true, ...(message ? { message } : {}), data });

/** The member's platform: the session's (named at login), else the X-App-Platform header. */
const platformOf = (req) => req.auth?.session?.platform ?? headerPlatformOf(req);

/**
 * The member's zone (set by requireAuth from X-Timezone / the stored zone):
 * local-time announcements and their oncePerDay day follow it.
 */
const timezoneOf = (req) => req.timezone ?? DEFAULT_USER_TIMEZONE;

// --- admin -----------------------------------------------------------------------

/** GET /api/admin/announcements?search&type&status&priority&audience&platform&date&page&pageSize */
export const getAdminAnnouncements = handle(async (req, res) => {
  ok(res, await listAdminAnnouncements(validateAnnouncementListQuery(req.query)));
});

/** GET /api/admin/announcements/:id */
export const getAdminAnnouncement = handle(async (req, res) => {
  ok(res, { announcement: await getAnnouncementById(req.params.id) });
});

/** POST /api/admin/announcements */
export const postAnnouncement = handle(async (req, res) => {
  const announcement = await createAnnouncement(parseAnnouncementBody(req.body, { create: true }), req.user._id);
  ok(res, { announcement }, 201, 'Announcement created');
});

/** PATCH /api/admin/announcements/:id */
export const patchAnnouncement = handle(async (req, res) => {
  const announcement = await updateAnnouncement(req.params.id, parseAnnouncementBody(req.body), req.user._id);
  ok(res, { announcement }, 200, 'Announcement updated');
});

/** POST /api/admin/announcements/:id/publish | /pause | /resume */
export const postPublishAnnouncement = handle(async (req, res) => {
  ok(res, { announcement: await publishAnnouncement(req.params.id, req.user._id) });
});
export const postPauseAnnouncement = handle(async (req, res) => {
  ok(res, { announcement: await pauseAnnouncement(req.params.id, req.user._id) });
});
export const postResumeAnnouncement = handle(async (req, res) => {
  ok(res, { announcement: await resumeAnnouncement(req.params.id, req.user._id) });
});

/** POST /api/admin/announcements/:id/duplicate */
export const postDuplicateAnnouncement = handle(async (req, res) => {
  ok(res, { announcement: await duplicateAnnouncement(req.params.id, req.user._id) }, 201, 'Announcement duplicated');
});

/** DELETE /api/admin/announcements/:id - refused while scheduled or active. */
export const removeAnnouncement = handle(async (req, res) => {
  await deleteAnnouncement(req.params.id);
  ok(res, {}, 200, 'Announcement deleted');
});

/** PUT /api/admin/announcements/:id/image - the image as the raw body. */
export const putAnnouncementImage = handle(async (req, res) => {
  ok(res, { announcement: await setAnnouncementImage(req.params.id, req.body, req.user._id) }, 200, 'Announcement image updated');
});

/** DELETE /api/admin/announcements/:id/image */
export const deleteAnnouncementImage = handle(async (req, res) => {
  ok(res, { announcement: await removeAnnouncementImage(req.params.id, req.user._id) }, 200, 'Announcement image removed');
});

/** GET /api/admin/announcements/:id/analytics?from&to */
export const getAnnouncementAnalytics = handle(async (req, res) => {
  ok(res, await announcementAnalytics(req.params.id, validateAnalyticsQuery(req.query)));
});

// --- app ---------------------------------------------------------------------------

/** GET /api/announcements/active?sessionId */
export const getActiveAnnouncements = handle(async (req, res) => {
  const { sessionId } = validateActiveQuery(req.query);
  ok(res, { announcements: await listActiveAnnouncements(req.user._id, platformOf(req), sessionId, timezoneOf(req)) });
});

/** POST /api/announcements/:id/events { eventId, type, sessionId } */
export const postAnnouncementEvent = handle(async (req, res) => {
  const input = validateAnnouncementEvent(req.body);
  const result = await recordAnnouncementEvent(req.user._id, req.params.id, input, platformOf(req), timezoneOf(req));
  ok(res, result, result.recorded ? 201 : 200);
});
