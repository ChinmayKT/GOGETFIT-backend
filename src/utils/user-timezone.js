import env from '../config/env.js';
import { addCalendarDays, businessDayOf, startOfBusinessDay } from './business-date.js';

/**
 * User timezones: the member's own IANA zone, for everything that is "the
 * member's today" (daily limits, rewards, plan access, Daily / Weekly Update).
 *
 * Three different clocks - never mix them up:
 *  - storage: plan days are STORED as the instant the day begins in IST
 *    (2023-11-10 -> 2023-11-09T18:30:00.000Z). Decode them with storageDayOf,
 *    write them with startOfStorageDay - always IST, whoever reads them.
 *  - user: userToday(now, tz) - the member's own calendar day.
 *  - business: businessDayOf(now) - the India business day, for analytics,
 *    payouts, coach capacity, coupons, banners and the OTP daily cap.
 *
 * Pure functions: independent of the server's own TZ, DST-correct (Intl).
 */

/** The zone every member has until their device first tells us theirs. */
export const DEFAULT_USER_TIMEZONE = 'Asia/Kolkata';

// Area/Location[/Sub] names or UTC. Rejects raw offsets ("+05:30", "GMT+5"),
// which Intl would otherwise accept and which carry no DST rules.
const IANA_NAME = /^(?:[A-Za-z][A-Za-z_-]*(?:\/[A-Za-z0-9][A-Za-z0-9_+-]*){1,2}|UTC|Etc\/UTC)$/;

// Zones Intl already accepted (emptied past 1000 entries, so bounded): checked
// on every member-day read, and building a formatter each time is the slow part.
const validZones = new Set();

/** Is [value] a usable IANA timezone identifier? */
export const isValidTimezone = (value) => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return false;
  if (!IANA_NAME.test(value)) return false;
  if (validZones.has(value)) return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(0);
    if (validZones.size >= 1000) validZones.clear();
    validZones.add(value);
    return true;
  } catch {
    return false;
  }
};

/** [value] trimmed when it is a valid IANA zone, else null. Never throws. */
export const normalizeTimezone = (value) => {
  if (typeof value !== 'string') return null;
  const tz = value.trim();
  return isValidTimezone(tz) ? tz : null;
};

/**
 * The zone that governs [user]'s day at [now]: a pending change once its
 * effectiveAt has passed, else the stored zone, else the default. Reads only
 * the loaded document - no query.
 */
export const userTimezoneOf = (user, now = new Date()) => {
  const pending = user?.timezonePending;
  if (pending?.timezone && pending.effectiveAt && new Date(pending.effectiveAt).getTime() <= now.getTime()) {
    const tz = normalizeTimezone(pending.timezone);
    if (tz) return tz;
  }
  return normalizeTimezone(user?.timezone) ?? DEFAULT_USER_TIMEZONE;
};

/** The member's calendar day (yyyy-mm-dd) at [now] in [timeZone]. */
export const userToday = (now, timeZone) => businessDayOf(now ?? new Date(), normalizeTimezone(timeZone) ?? DEFAULT_USER_TIMEZONE);

/** The member's local wall clock at [now]: day, HH:mm and minutes since local midnight. */
export const userLocalDateTime = (now, timeZone) => {
  const tz = normalizeTimezone(timeZone) ?? DEFAULT_USER_TIMEZONE;
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
      .formatToParts(now ?? new Date())
      .map((x) => [x.type, x.value]),
  );
  const hour = Number(p.hour) % 24;
  const minute = Number(p.minute);
  return {
    timezone: tz,
    day: `${p.year}-${p.month}-${p.day}`,
    time: `${String(hour).padStart(2, '0')}:${p.minute}`,
    minutes: hour * 60 + minute,
  };
};

/** The instant [day] (yyyy-mm-dd) begins in [timeZone]. */
export const startOfUserDay = (day, timeZone) => startOfBusinessDay(day, normalizeTimezone(timeZone) ?? DEFAULT_USER_TIMEZONE);

/** The instant the member's NEXT local day begins, after [now]. */
export const nextUserMidnight = (now, timeZone) => startOfUserDay(addCalendarDays(userToday(now, timeZone), 1), timeZone);

/**
 * The yyyy-mm-dd a STORED plan day stands for (an IST-midnight Date). Always
 * the storage zone - decoding with a user's zone would shift every plan a day.
 */
export const storageDayOf = (date) => businessDayOf(date, env.businessTimezone);

/** The Date a plan day (yyyy-mm-dd) is stored as: its IST midnight. */
export const startOfStorageDay = (day) => startOfBusinessDay(day, env.businessTimezone);

/**
 * The day a day-keyed write (Intake, Daily Update, Weekly Update, reward)
 * lands on: the member's today, but never before [latestUsedDay] - the
 * newest day key they already wrote. A trip (or a timezone switch) west can
 * then never reopen a day that was already used: the member stays on it until
 * their own calendar catches up. Day keys compare as strings.
 */
export const dayNotBefore = (today, latestUsedDay) => (latestUsedDay && latestUsedDay > today ? latestUsedDay : today);

export default {
  DEFAULT_USER_TIMEZONE,
  isValidTimezone,
  normalizeTimezone,
  userTimezoneOf,
  userToday,
  userLocalDateTime,
  startOfUserDay,
  nextUserMidnight,
  storageDayOf,
  startOfStorageDay,
  dayNotBefore,
};
