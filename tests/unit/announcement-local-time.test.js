import test from 'node:test';
import assert from 'node:assert/strict';

import {
  frequencyDayOf,
  isEligible,
  isInLocalWindow,
  isLiveFor,
  localWindowEnvelope,
  memberWindowBounds,
  zonedInstant,
} from '../../src/utils/announcement-rules.js';
import { ANNOUNCEMENT_DEFAULTS, assertAnnouncement, parseAnnouncementBody } from '../../src/validators/announcement.validator.js';

/**
 * scheduleMode 'localTime': a wall-clock window read in each member's zone.
 * Instants below are written out in UTC by hand (not computed with the code
 * under test), so a wrong offset or DST rule fails here.
 */

// 17:00-18:00 on 12-15 Mar 2027. New York springs forward on Sun 14 Mar 2027.
const MARCH = { startDay: '2027-03-12', endDay: '2027-03-15', startTime: '17:00', endTime: '18:00' };
const z = (iso) => new Date(iso);
const inWin = (iso, tz, w = MARCH) => isInLocalWindow(w, z(iso), tz);

test('India (IST, UTC+5:30): boundary minutes 16:59 / 17:00 / 17:59 / 18:00', () => {
  assert.equal(inWin('2027-03-12T11:29:00Z', 'Asia/Kolkata'), false, '16:59 IST');
  assert.equal(inWin('2027-03-12T11:30:00Z', 'Asia/Kolkata'), true, '17:00 IST');
  assert.equal(inWin('2027-03-12T12:29:00Z', 'Asia/Kolkata'), true, '17:59 IST');
  assert.equal(inWin('2027-03-12T12:30:00Z', 'Asia/Kolkata'), false, '18:00 IST (end is exclusive)');
});

test('the same window is 5-6 PM in each zone: New York, London, Dubai, UTC', () => {
  // Fri 12 Mar: New York is still EST (UTC-5); London GMT; Dubai UTC+4.
  assert.equal(inWin('2027-03-12T21:59:00Z', 'America/New_York'), false, '16:59 EST');
  assert.equal(inWin('2027-03-12T22:00:00Z', 'America/New_York'), true, '17:00 EST');
  assert.equal(inWin('2027-03-12T22:59:00Z', 'America/New_York'), true, '17:59 EST');
  assert.equal(inWin('2027-03-12T23:00:00Z', 'America/New_York'), false, '18:00 EST');
  assert.equal(inWin('2027-03-12T11:30:00Z', 'America/New_York'), false, '17:00 IST is 06:30 in New York');

  assert.equal(inWin('2027-03-12T16:59:00Z', 'Europe/London'), false);
  assert.equal(inWin('2027-03-12T17:00:00Z', 'Europe/London'), true);
  assert.equal(inWin('2027-03-12T17:59:00Z', 'Europe/London'), true);
  assert.equal(inWin('2027-03-12T18:00:00Z', 'Europe/London'), false);

  assert.equal(inWin('2027-03-12T12:59:00Z', 'Asia/Dubai'), false);
  assert.equal(inWin('2027-03-12T13:00:00Z', 'Asia/Dubai'), true);
  assert.equal(inWin('2027-03-12T13:59:00Z', 'Asia/Dubai'), true);
  assert.equal(inWin('2027-03-12T14:00:00Z', 'Asia/Dubai'), false);

  assert.equal(inWin('2027-03-12T16:59:00Z', 'UTC'), false);
  assert.equal(inWin('2027-03-12T17:00:00Z', 'UTC'), true);
  assert.equal(inWin('2027-03-12T17:59:00Z', 'UTC'), true);
  assert.equal(inWin('2027-03-12T18:00:00Z', 'UTC'), false);
});

test('New York across DST: spring forward (14 Mar) moves the UTC window an hour earlier', () => {
  // Sat 13 Mar, EST: 17:00 = 22:00Z.
  assert.equal(inWin('2027-03-13T22:00:00Z', 'America/New_York'), true);
  assert.equal(inWin('2027-03-13T21:00:00Z', 'America/New_York'), false);
  // Sun 14 Mar, EDT (UTC-4): 17:00 = 21:00Z; 22:00Z is already 18:00.
  assert.equal(inWin('2027-03-14T20:59:00Z', 'America/New_York'), false, '16:59 EDT');
  assert.equal(inWin('2027-03-14T21:00:00Z', 'America/New_York'), true, '17:00 EDT');
  assert.equal(inWin('2027-03-14T21:59:00Z', 'America/New_York'), true, '17:59 EDT');
  assert.equal(inWin('2027-03-14T22:00:00Z', 'America/New_York'), false, '18:00 EDT');
  assert.equal(inWin('2027-03-15T21:30:00Z', 'America/New_York'), true, 'Mon 15 Mar, EDT');
});

test('New York and London fall back: the window follows the local clock', () => {
  // New York falls back on Sun 7 Nov 2027; London on Sun 31 Oct 2027.
  const nov = { startDay: '2027-11-06', endDay: '2027-11-07', startTime: '17:00', endTime: '18:00' };
  assert.equal(inWin('2027-11-06T21:00:00Z', 'America/New_York', nov), true, 'Sat 17:00 EDT');
  assert.equal(inWin('2027-11-07T21:00:00Z', 'America/New_York', nov), false, 'Sun 16:00 EST');
  assert.equal(inWin('2027-11-07T22:00:00Z', 'America/New_York', nov), true, 'Sun 17:00 EST');
  const oct = { startDay: '2027-10-30', endDay: '2027-10-31', startTime: '17:00', endTime: '18:00' };
  assert.equal(inWin('2027-10-30T16:00:00Z', 'Europe/London', oct), true, 'Sat 17:00 BST');
  assert.equal(inWin('2027-10-31T16:00:00Z', 'Europe/London', oct), false, 'Sun 16:00 GMT');
  assert.equal(inWin('2027-10-31T17:00:00Z', 'Europe/London', oct), true, 'Sun 17:00 GMT');
});

test('day range edges are inclusive, in the member\'s own calendar', () => {
  assert.equal(inWin('2027-03-11T12:00:00Z', 'Asia/Kolkata'), false, 'day before startDay');
  assert.equal(inWin('2027-03-12T12:00:00Z', 'Asia/Kolkata'), true, 'startDay');
  assert.equal(inWin('2027-03-15T12:00:00Z', 'Asia/Kolkata'), true, 'endDay is inclusive');
  assert.equal(inWin('2027-03-16T12:00:00Z', 'Asia/Kolkata'), false, 'day after endDay');
  // 15 Mar 17:30 in New York is already 16 Mar in India: shown in New York only.
  assert.equal(inWin('2027-03-15T21:30:00Z', 'America/New_York'), true);
  assert.equal(inWin('2027-03-15T21:30:00Z', 'Asia/Kolkata'), false);
  assert.equal(isInLocalWindow(null, z('2027-03-12T12:00:00Z'), 'UTC'), false);
});

test('envelope: opens at UTC+14 on startDay, closes at UTC-12 on endDay, and holds every zone\'s window', () => {
  const env = localWindowEnvelope(MARCH);
  assert.equal(env.startsAt.toISOString(), '2027-03-12T03:00:00.000Z');
  assert.equal(env.endsAt.toISOString(), '2027-03-16T06:00:00.000Z');
  for (const tz of ['Pacific/Kiritimati', 'Asia/Kolkata', 'Asia/Dubai', 'Europe/London', 'UTC', 'America/New_York', 'America/Los_Angeles', 'Pacific/Pago_Pago', 'Etc/GMT+12']) {
    const b = memberWindowBounds(MARCH, tz);
    assert.ok(b.startsAt >= env.startsAt, `${tz} opens inside the envelope`);
    assert.ok(b.endsAt <= env.endsAt, `${tz} closes inside the envelope`);
  }
});

test('zonedInstant: wall clock to UTC, DST-correct (incl. skipped and repeated times)', () => {
  assert.equal(zonedInstant('2027-03-12', '17:00', 'Asia/Kolkata').toISOString(), '2027-03-12T11:30:00.000Z');
  assert.equal(zonedInstant('2027-03-13', '17:00', 'America/New_York').toISOString(), '2027-03-13T22:00:00.000Z');
  assert.equal(zonedInstant('2027-03-14', '17:00', 'America/New_York').toISOString(), '2027-03-14T21:00:00.000Z');
  assert.equal(zonedInstant('2027-07-01', '17:00', 'Europe/London').toISOString(), '2027-07-01T16:00:00.000Z');
  // 02:30 does not exist in New York on 14 Mar: resolves to just after the jump (03:30 EDT).
  assert.equal(zonedInstant('2027-03-14', '02:30', 'America/New_York').toISOString(), '2027-03-14T07:30:00.000Z');
  // 01:30 happens twice on 7 Nov: one of the two real instants.
  assert.ok(['2027-11-07T05:30:00.000Z', '2027-11-07T06:30:00.000Z'].includes(zonedInstant('2027-11-07', '01:30', 'America/New_York').toISOString()));
});

test('isLiveFor: published, in the envelope, and in the member\'s window; absolute ignores the zone', () => {
  const doc = { state: 'published', scheduleMode: 'localTime', localWindow: MARCH, ...localWindowEnvelope(MARCH) };
  assert.equal(isLiveFor(doc, z('2027-03-12T11:30:00Z'), 'Asia/Kolkata'), true);
  assert.equal(isLiveFor(doc, z('2027-03-12T11:30:00Z'), 'America/New_York'), false);
  assert.equal(isLiveFor({ ...doc, state: 'paused' }, z('2027-03-12T11:30:00Z'), 'Asia/Kolkata'), false);
  const absolute = { state: 'published', scheduleMode: 'absolute', startsAt: z('2027-03-12T00:00:00Z'), endsAt: z('2027-03-13T00:00:00Z') };
  assert.equal(isLiveFor(absolute, z('2027-03-12T11:30:00Z'), 'America/New_York'), true);
  assert.equal(isLiveFor({ ...absolute, scheduleMode: undefined }, z('2027-03-12T11:30:00Z')), true, 'old records have no mode');
});

test('oncePerDay: the member\'s local day for localTime, the announcement timezone for absolute', () => {
  // 03:00Z on 13 Mar = 22:00 on 12 Mar in New York, 08:30 on 13 Mar in India.
  const now = z('2027-03-13T03:00:00Z');
  const local = { scheduleMode: 'localTime', localWindow: MARCH, timezone: 'Asia/Kolkata', frequency: 'oncePerDay', priority: 'normal' };
  const absolute = { ...local, scheduleMode: 'absolute', localWindow: null };
  assert.equal(frequencyDayOf(local, now, 'America/New_York'), '2027-03-12');
  assert.equal(frequencyDayOf(absolute, now, 'America/New_York'), '2027-03-13', 'absolute keeps its own timezone');
  const seen12 = { firstSeenAt: now, impressions: 1, lastSeenDay: '2027-03-12' };
  assert.equal(isEligible(local, seen12, { now, timezone: 'America/New_York' }), false, 'still 12 Mar in New York');
  assert.equal(isEligible(local, seen12, { now, timezone: 'Asia/Kolkata' }), true, 'already 13 Mar in India');
  assert.equal(isEligible(absolute, seen12, { now, timezone: 'America/New_York' }), true, 'absolute: 13 Mar IST');
  // Priority override unchanged: important keeps showing until acknowledged, whatever the day.
  const important = { ...local, priority: 'important' };
  assert.equal(isEligible(important, seen12, { now, timezone: 'America/New_York' }), true);
  assert.equal(isEligible(important, { ...seen12, acknowledgedAt: now }, { now, timezone: 'America/New_York' }), false);
});

// --- validation -----------------------------------------------------------------

const draft = (over = {}) => ({ ...structuredClone(ANNOUNCEMENT_DEFAULTS), name: 'x', ...over });
const NOW = new Date('2027-03-01T00:00:00Z');

test('body: scheduleMode enum and localWindow shape are validated', () => {
  const ok = parseAnnouncementBody({ scheduleMode: 'localTime', localWindow: MARCH });
  assert.deepEqual(ok, { scheduleMode: 'localTime', localWindow: MARCH });
  assert.deepEqual(parseAnnouncementBody({ localWindow: null }), { localWindow: null });
  const bad = [
    [{ scheduleMode: 'local' }, /scheduleMode must be one of/],
    [{ localWindow: 'x' }, /localWindow must be an object/],
    [{ localWindow: { ...MARCH, tz: 'UTC' } }, /Unknown field\(s\) in localWindow: tz/],
    [{ localWindow: { ...MARCH, startDay: '2027-02-30' } }, /startDay must be a date/],
    [{ localWindow: { ...MARCH, endDay: undefined } }, /endDay must be a date/],
    [{ localWindow: { ...MARCH, startTime: '5:00' } }, /startTime must be a time/],
    [{ localWindow: { ...MARCH, endTime: '24:00' } }, /endTime must be a time/],
    [{ localWindow: { ...MARCH, endDay: '2027-03-11' } }, /endDay must be on or after startDay/],
    [{ localWindow: { ...MARCH, endTime: '17:00' } }, /endTime must be after startTime/],
    [{ localWindow: { ...MARCH, startTime: '22:00', endTime: '02:00' } }, /cannot cross midnight/],
    [{ localWindow: { ...MARCH, endDay: '2028-03-12' } }, /at most 366 days/],
  ];
  for (const [body, rx] of bad) assert.throws(() => parseAnnouncementBody(body), rx, JSON.stringify(body));
});

test('assert: localTime derives startsAt / endsAt from the window; absolute drops the window', () => {
  const a = assertAnnouncement(draft({ scheduleMode: 'localTime', localWindow: MARCH, startsAt: new Date(0), endsAt: new Date(1) }), { now: NOW });
  assert.equal(a.startsAt.toISOString(), '2027-03-12T03:00:00.000Z', 'supplied dates are replaced');
  assert.equal(a.endsAt.toISOString(), '2027-03-16T06:00:00.000Z');
  const empty = assertAnnouncement(draft({ scheduleMode: 'localTime', localWindow: null }), { now: NOW });
  assert.equal(empty.startsAt, null, 'a draft may leave the window out');
  const b = assertAnnouncement(draft({ scheduleMode: 'absolute', localWindow: MARCH }), { now: NOW });
  assert.equal(b.localWindow, null);
  const c = assertAnnouncement(draft({}), { now: NOW });
  assert.equal(c.scheduleMode, 'absolute', 'default keeps today\'s behaviour');
});

test('assert: publishing localTime needs the window; an ended envelope is refused with rejectEnded', () => {
  const pub = {
    state: 'published', badgeLabel: 'b', title: 't', message: 'm', primaryText: 'p', scheduleMode: 'localTime',
  };
  assert.throws(() => assertAnnouncement(draft({ ...pub, localWindow: null }), { now: NOW }), /localWindow is required to publish/);
  assert.doesNotThrow(() => assertAnnouncement(draft({ ...pub, localWindow: MARCH }), { now: NOW, rejectEnded: true }));
  // 16 Mar 05:00Z: still 15 Mar 18:00-ish somewhere west - not yet ended everywhere.
  assert.doesNotThrow(() => assertAnnouncement(draft({ ...pub, localWindow: MARCH }), { now: new Date('2027-03-16T05:59:00Z'), rejectEnded: true }));
  assert.throws(
    () => assertAnnouncement(draft({ ...pub, localWindow: MARCH }), { now: new Date('2027-03-16T06:00:00Z'), rejectEnded: true }),
    /already passed/,
  );
});
