import mongoose from 'mongoose';

import { BANNER_DESTINATIONS, BANNER_TARGET_KIND, BANNER_TARGET_REQUIRED } from '../models/banner.model.js';
import {
  ANNOUNCEMENT_ACTION_MATRIX,
  ANNOUNCEMENT_AUDIENCES,
  ANNOUNCEMENT_BADGE_COLORS,
  ANNOUNCEMENT_BUTTON_LAYOUTS,
  ANNOUNCEMENT_EVENT_TYPES,
  ANNOUNCEMENT_FREQUENCIES,
  ANNOUNCEMENT_LIMITS,
  ANNOUNCEMENT_PRIMARY_ACTIONS,
  ANNOUNCEMENT_PRIORITIES,
  ANNOUNCEMENT_SCHEDULE_MODES,
  ANNOUNCEMENT_SECONDARY_ACTIONS,
  ANNOUNCEMENT_STATUSES,
  ANNOUNCEMENT_TIMEZONES,
  ANNOUNCEMENT_TYPES,
  OFFER_SCREEN_TARGETS,
} from '../models/announcement.model.js';
import { localWindowEnvelope, minutesOf } from '../utils/announcement-rules.js';
import { isCalendarDay } from '../utils/business-date.js';
import { ERROR_CODES, badRequest } from '../utils/errors.js';
import { MAX_PAGE, PAGE_SIZE } from '../utils/pagination.js';

const fail = (message) => {
  throw badRequest(ERROR_CODES.VALIDATION_ERROR, message);
};

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Banner destinations an announcement button may open (all but 'none'). */
export const APP_SCREEN_TARGETS = BANNER_DESTINATIONS.filter((d) => d !== 'none');

const TEXT_FIELDS = ['name', 'badgeLabel', 'title', 'message', 'primaryText', 'secondaryText'];
const ENUM_FIELDS = {
  type: ANNOUNCEMENT_TYPES,
  badgeColor: ANNOUNCEMENT_BADGE_COLORS,
  buttonLayout: ANNOUNCEMENT_BUTTON_LAYOUTS,
  audience: ANNOUNCEMENT_AUDIENCES,
  frequency: ANNOUNCEMENT_FREQUENCIES,
  priority: ANNOUNCEMENT_PRIORITIES,
  timezone: ANNOUNCEMENT_TIMEZONES,
  scheduleMode: ANNOUNCEMENT_SCHEDULE_MODES,
};
const EDITABLE = [
  ...TEXT_FIELDS,
  ...Object.keys(ENUM_FIELDS),
  'primaryAction',
  'secondaryAction',
  'startsAt',
  'endsAt',
  'localWindow',
  'state',
];
const ACTION_KEYS = ['type', 'target', 'altTarget', 'targetId'];

/** What a new draft starts from when the form leaves a field out. */
export const ANNOUNCEMENT_DEFAULTS = Object.freeze({
  type: 'feature',
  badgeLabel: '',
  badgeColor: 'blue',
  title: '',
  message: '',
  buttonLayout: 'one',
  primaryText: '',
  primaryAction: { type: 'dismiss', target: '', altTarget: '', targetId: null },
  secondaryText: '',
  secondaryAction: { type: 'dismiss', target: '', altTarget: '', targetId: null },
  audience: 'all',
  frequency: 'oncePerUser',
  startsAt: null,
  endsAt: null,
  timezone: 'Asia/Kolkata',
  scheduleMode: 'absolute',
  localWindow: null,
  priority: 'normal',
  state: 'draft',
});

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
const LOCAL_WINDOW_KEYS = ['startDay', 'endDay', 'startTime', 'endTime'];
/** A local window may span at most this many days (a year and a day). */
export const LOCAL_WINDOW_MAX_DAYS = 366;

/**
 * localWindow: null, or all four fields. Only same-day windows: endTime must
 * be after startTime (an overnight window would need its own day arithmetic;
 * split it into two announcements instead).
 */
const validateLocalWindow = (value) => {
  if (value === null) return null;
  if (!isPlainObject(value)) fail('localWindow must be an object or null');
  const unknown = Object.keys(value).filter((k) => !LOCAL_WINDOW_KEYS.includes(k));
  if (unknown.length) fail(`Unknown field(s) in localWindow: ${unknown.join(', ')}`);
  for (const key of ['startDay', 'endDay']) {
    if (!isCalendarDay(value[key])) fail(`localWindow.${key} must be a date (yyyy-mm-dd)`);
  }
  for (const key of ['startTime', 'endTime']) {
    if (typeof value[key] !== 'string' || !HH_MM.test(value[key])) fail(`localWindow.${key} must be a time (HH:mm, 00:00-23:59)`);
  }
  if (value.endDay < value.startDay) fail('localWindow.endDay must be on or after startDay');
  const days = Math.round((Date.parse(`${value.endDay}T00:00:00Z`) - Date.parse(`${value.startDay}T00:00:00Z`)) / 86_400_000) + 1;
  if (days > LOCAL_WINDOW_MAX_DAYS) fail(`localWindow can span at most ${LOCAL_WINDOW_MAX_DAYS} days`);
  if (minutesOf(value.endTime) <= minutesOf(value.startTime)) {
    fail('localWindow.endTime must be after startTime (windows cannot cross midnight)');
  }
  return { startDay: value.startDay, endDay: value.endDay, startTime: value.startTime, endTime: value.endTime };
};

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

const validateText = (value, field) => {
  if (typeof value !== 'string') fail(`${field} must be text`);
  const text = value.trim();
  if (text.length > ANNOUNCEMENT_LIMITS[field]) fail(`${field} must be at most ${ANNOUNCEMENT_LIMITS[field]} characters`);
  return text;
};

const validateInstant = (value, field) => {
  if (value === null) return null;
  if (typeof value !== 'string' || !ISO_INSTANT.test(value)) {
    fail(`${field} must be an ISO-8601 date-time (e.g. 2026-12-24T10:00:00Z) or null`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) fail(`${field} must be a valid date-time`);
  return date;
};

/** The button object's own shape; what it may point at is checked with the whole announcement. */
const validateActionShape = (value, field, allowedTypes) => {
  if (!isPlainObject(value)) fail(`${field} must be an object`);
  const unknown = Object.keys(value).filter((k) => !ACTION_KEYS.includes(k));
  if (unknown.length) fail(`Unknown field(s) in ${field}: ${unknown.join(', ')}`);
  if (!allowedTypes.includes(value.type)) fail(`${field}.type must be one of: ${allowedTypes.join(', ')}`);
  const str = (v, key) => {
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') fail(`${field}.${key} must be text`);
    const t = v.trim();
    if (t.length > 2048) fail(`${field}.${key} is too long`);
    return t;
  };
  let targetId = null;
  if (value.targetId !== undefined && value.targetId !== null && value.targetId !== '') {
    if (typeof value.targetId !== 'string' || !mongoose.isValidObjectId(value.targetId)) fail(`${field}.targetId must be a valid id`);
    targetId = value.targetId;
  }
  return { type: value.type, target: str(value.target, 'target'), altTarget: str(value.altTarget, 'altTarget'), targetId };
};

/**
 * POST / PATCH body: each supplied field checked on its own and normalized.
 * Unknown fields are refused. Cross-field rules run on the merged result
 * (assertAnnouncement), so a PATCH is judged as the whole announcement.
 */
export const parseAnnouncementBody = (body, { create = false } = {}) => {
  if (!isPlainObject(body)) fail('A JSON body is required');
  const unknown = Object.keys(body).filter((k) => !EDITABLE.includes(k));
  if (unknown.length) fail(`Unknown field(s): ${unknown.join(', ')}`);
  const out = {};
  for (const field of TEXT_FIELDS) if (body[field] !== undefined) out[field] = validateText(body[field], field);
  for (const [field, list] of Object.entries(ENUM_FIELDS)) {
    if (body[field] === undefined) continue;
    if (!list.includes(body[field])) fail(`${field} must be one of: ${list.join(', ')}`);
    out[field] = body[field];
  }
  if (body.primaryAction !== undefined) {
    out.primaryAction = validateActionShape(body.primaryAction, 'primaryAction', ANNOUNCEMENT_PRIMARY_ACTIONS);
  }
  if (body.secondaryAction !== undefined) {
    out.secondaryAction = validateActionShape(body.secondaryAction, 'secondaryAction', ANNOUNCEMENT_SECONDARY_ACTIONS);
  }
  if (body.startsAt !== undefined) out.startsAt = validateInstant(body.startsAt, 'startsAt');
  if (body.endsAt !== undefined) out.endsAt = validateInstant(body.endsAt, 'endsAt');
  if (body.localWindow !== undefined) out.localWindow = validateLocalWindow(body.localWindow);
  if (body.state !== undefined) {
    if (!['draft', 'published'].includes(body.state)) fail('state must be draft or published');
    out.state = body.state;
  }
  if (out.name === '' || (create && out.name === undefined)) fail('name is required');
  if (!create && Object.keys(out).length === 0) fail('No editable fields supplied');
  return out;
};

/** An absolute https URL with a host (no credentials). */
export const isHttpsUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
};

const hostIs = (value, host) => {
  try {
    return new URL(value).hostname.toLowerCase() === host;
  } catch {
    return false;
  }
};

export const isAppStoreUrl = (value) => isHttpsUrl(value) && hostIs(value, 'apps.apple.com');
export const isPlayStoreUrl = (value) =>
  isHttpsUrl(value) && hostIs(value, 'play.google.com') && new URL(value).pathname.startsWith('/store/apps/');

/**
 * What one button may point at. Non-empty values must be valid even on a
 * draft; empty required values are refused only when [publishing].
 * Returns the normalized action (unused fields cleared).
 */
const checkAction = (action, field, { audience, publishing }) => {
  const need = (ok, message) => {
    if (!ok && publishing) fail(message);
  };
  const { type, target, altTarget, targetId } = action;
  const clean = { type, target: '', altTarget: '', targetId: null };
  if (type !== 'storeByPlatform' && altTarget) fail(`${field}.altTarget is only used by storeByPlatform`);
  if (type !== 'appScreen' && type !== 'offerScreen' && targetId) fail(`${field}.targetId is only used by appScreen and offerScreen`);

  switch (type) {
    case 'offerScreen':
      if (target && !OFFER_SCREEN_TARGETS.includes(target)) fail(`${field}.target must be one of: ${OFFER_SCREEN_TARGETS.join(', ')}`);
      need(target, `${field}.target is required: choose an offer screen`);
      if (targetId && target !== 'coach') fail(`${field}.targetId is only used by the coach offer screen`);
      if (target === 'coach') need(targetId, `${field}.targetId is required: choose a coach`);
      return { ...clean, target, targetId: target === 'coach' ? targetId : null };
    case 'appScreen': {
      if (target && !APP_SCREEN_TARGETS.includes(target)) fail(`${field}.target must be one of: ${APP_SCREEN_TARGETS.join(', ')}`);
      need(target, `${field}.target is required: choose an app screen`);
      if (targetId && !target) fail(`${field}.targetId needs a target screen`);
      const kind = BANNER_TARGET_KIND[target];
      if (targetId && !kind) fail(`${field}.targetId is not used by the ${target} screen`);
      if (kind && BANNER_TARGET_REQUIRED.includes(target)) need(targetId, `${field}.targetId is required: choose a ${kind}`);
      return { ...clean, target, targetId };
    }
    case 'website':
      if (target && !isHttpsUrl(target)) fail(`${field}.target must be an absolute https:// URL`);
      need(target, `${field}.target is required: enter a website URL`);
      return { ...clean, target };
    case 'storeByPlatform': {
      const wantsIos = audience !== 'android';
      const wantsAndroid = audience !== 'ios';
      // The link the audience never uses is saved empty.
      const ios = wantsIos ? target : '';
      const android = wantsAndroid ? altTarget : '';
      if (ios && !isAppStoreUrl(ios)) fail(`${field}.target must be an App Store link (https://apps.apple.com/...)`);
      if (android && !isPlayStoreUrl(android)) fail(`${field}.altTarget must be a Play Store link (https://play.google.com/store/apps/...)`);
      if (wantsIos) need(ios, `${field}.target is required: enter the App Store link`);
      if (wantsAndroid) need(android, `${field}.altTarget is required: enter the Play Store link`);
      return { ...clean, target: ios, altTarget: android };
    }
    default:
      // dismiss / none carry nothing.
      if (target) fail(`${field}.target is not used by ${type}`);
      return clean;
  }
};

/**
 * The whole announcement, after merging a body onto defaults or the stored
 * record. Always enforced: the action matrix, well-formed targets, endsAt
 * after startsAt, offer + critical, a well-formed localWindow. When
 * published: every text, both dates (or the localWindow) and every target;
 * with [rejectEnded] also an end in the future (for localTime: the window
 * must still be open somewhere in the world). Returns the normalized fields
 * to save - for localTime with startsAt / endsAt derived from the window.
 */
export const assertAnnouncement = (input, { now, rejectEnded = false } = {}) => {
  const a = { ...input };
  const publishing = a.state === 'published';
  const matrix = ANNOUNCEMENT_ACTION_MATRIX[a.type];

  if (a.type === 'offer' && a.priority === 'critical') fail('An offer cannot be critical');

  if (!matrix.primary.includes(a.primaryAction.type)) {
    fail(`A ${a.type} announcement's primary button must be one of: ${matrix.primary.join(', ')}`);
  }
  a.primaryAction = checkAction(a.primaryAction, 'primaryAction', { audience: a.audience, publishing });

  if (a.buttonLayout === 'one') {
    a.secondaryText = '';
    a.secondaryAction = { type: matrix.secondary[0], target: '', altTarget: '', targetId: null };
  } else {
    if (!matrix.secondary.includes(a.secondaryAction.type)) {
      fail(`A ${a.type} announcement's secondary button must be one of: ${matrix.secondary.join(', ')}`);
    }
    a.secondaryAction = checkAction(a.secondaryAction, 'secondaryAction', { audience: a.audience, publishing });
  }

  // localTime: the window is the schedule; startsAt / endsAt are derived from
  // it (any supplied value is replaced). absolute: no window is kept.
  if ((a.scheduleMode ?? 'absolute') === 'localTime') {
    a.scheduleMode = 'localTime';
    a.localWindow = a.localWindow ? validateLocalWindow(a.localWindow) : null;
    const envelope = a.localWindow ? localWindowEnvelope(a.localWindow) : { startsAt: null, endsAt: null };
    a.startsAt = envelope.startsAt;
    a.endsAt = envelope.endsAt;
    if (publishing && !a.localWindow) fail('localWindow is required to publish a local-time announcement');
  } else {
    a.scheduleMode = 'absolute';
    a.localWindow = null;
  }

  if (a.startsAt && a.endsAt && a.endsAt.getTime() <= a.startsAt.getTime()) fail('endsAt must be after startsAt');

  if (publishing) {
    for (const field of ['badgeLabel', 'title', 'message', 'primaryText']) {
      if (!a[field]) fail(`${field} is required to publish`);
    }
    if (a.buttonLayout === 'two' && !a.secondaryText) fail('secondaryText is required to publish with two buttons');
    if (!a.startsAt) fail('startsAt is required to publish');
    if (!a.endsAt) fail('endsAt is required to publish');
    if (rejectEnded && a.endsAt.getTime() <= now.getTime()) fail('endsAt has already passed: this announcement would never show');
  }
  return a;
};

/** ?search&type&status&priority&audience&platform&date&page&pageSize */
export const validateAnnouncementListQuery = (query = {}) => {
  const out = { search: '', type: '', status: '', priority: '', audience: '', platform: '', date: '', page: 1, pageSize: PAGE_SIZE };
  if (query.search !== undefined) {
    if (typeof query.search !== 'string') fail('search must be a string');
    out.search = query.search.trim();
    if (out.search.length > 100) fail('search must be at most 100 characters');
  }
  const enums = {
    type: ANNOUNCEMENT_TYPES,
    status: ANNOUNCEMENT_STATUSES,
    priority: ANNOUNCEMENT_PRIORITIES,
    audience: ANNOUNCEMENT_AUDIENCES,
    platform: ['android', 'ios'],
  };
  for (const [key, list] of Object.entries(enums)) {
    if (query[key] === undefined || query[key] === '') continue;
    if (!list.includes(query[key])) fail(`${key} must be one of: ${list.join(', ')}`);
    out[key] = query[key];
  }
  if (query.date !== undefined && query.date !== '') {
    if (!isCalendarDay(query.date)) fail('date must be a date (yyyy-mm-dd)');
    out.date = query.date;
  }
  // Every page is 25: a malformed page/pageSize is a 400, a large one is clamped, never refused.
  for (const key of ['page', 'pageSize']) {
    if (query[key] === undefined) continue;
    const n = Number(query[key]);
    if (!Number.isInteger(n) || n < 1) fail(`${key} must be a whole number from 1`);
    if (key === 'page') out.page = Math.min(n, MAX_PAGE);
  }
  return out;
};

export const ANALYTICS_MAX_DAYS = 366;

/** ?from&to (yyyy-mm-dd, both optional, inclusive). */
export const validateAnalyticsQuery = (query = {}) => {
  const out = { from: null, to: null };
  for (const key of ['from', 'to']) {
    if (query[key] === undefined || query[key] === '') continue;
    if (!isCalendarDay(query[key])) fail(`${key} must be a date (yyyy-mm-dd)`);
    out[key] = query[key];
  }
  if (out.from && out.to && out.from > out.to) fail('from must be on or before to');
  return out;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value) => typeof value === 'string' && UUID.test(value);

/** ?sessionId (optional uuid). */
export const validateActiveQuery = (query = {}) => {
  if (query.sessionId === undefined || query.sessionId === '') return { sessionId: null };
  if (!isUuid(query.sessionId)) fail('sessionId must be a uuid');
  return { sessionId: query.sessionId.toLowerCase() };
};

/** POST /api/announcements/:id/events body. */
export const validateAnnouncementEvent = (body) => {
  if (!isPlainObject(body)) fail('A JSON body is required');
  const unknown = Object.keys(body).filter((k) => !['eventId', 'type', 'sessionId'].includes(k));
  if (unknown.length) fail(`Unknown field(s): ${unknown.join(', ')}`);
  if (!isUuid(body.eventId)) fail('eventId must be a uuid');
  if (!isUuid(body.sessionId)) fail('sessionId must be a uuid');
  if (!ANNOUNCEMENT_EVENT_TYPES.includes(body.type)) fail(`type must be one of: ${ANNOUNCEMENT_EVENT_TYPES.join(', ')}`);
  // Every popup closes only with one of its buttons (no X, Back or outside
  // tap), so a dismissal can no longer happen; one is refused, never counted.
  // ('dismiss' stays a stored type for the events recorded before.)
  if (body.type === 'dismiss') fail('dismiss is not recorded: announcements close only with a button');
  return { eventId: body.eventId.toLowerCase(), type: body.type, sessionId: body.sessionId.toLowerCase() };
};
