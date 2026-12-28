import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_USER_TIMEZONE,
  dayNotBefore,
  isValidTimezone,
  nextUserMidnight,
  normalizeTimezone,
  startOfStorageDay,
  startOfUserDay,
  storageDayOf,
  userLocalDateTime,
  userTimezoneOf,
  userToday,
} from '../../src/utils/user-timezone.js';
import { planTimezoneUpdate, timezoneFromRequest } from '../../src/services/user-timezone.service.js';

/**
 * Pure timezone helpers. Every expectation is an absolute instant, so the
 * suite must pass whatever the server's own TZ is (run it under
 * TZ=Asia/Kolkata, UTC and America/New_York).
 */

const NY = 'America/New_York';
const LONDON = 'Europe/London';
const IST = 'Asia/Kolkata';
const at = (iso) => new Date(iso);

test('valid IANA names are accepted, offsets and junk are not', () => {
  for (const tz of [IST, NY, LONDON, 'UTC', 'Etc/UTC', 'America/Argentina/Buenos_Aires', 'America/Port-au-Prince', 'Asia/Calcutta']) {
    assert.equal(isValidTimezone(tz), true, tz);
  }
  for (const tz of ['+05:30', '-0400', 'GMT+5', 'UTC+5:30', 'IST', 'Foo/Bar', '', '   ', null, undefined, 42, {}, `Asia/${'x'.repeat(70)}`]) {
    assert.equal(isValidTimezone(tz), false, String(tz));
  }
});

test('normalizeTimezone trims valid names and returns null otherwise', () => {
  assert.equal(normalizeTimezone('  America/New_York '), NY);
  assert.equal(normalizeTimezone('Asia/Calcutta'), 'Asia/Calcutta', 'legacy alias kept as sent');
  assert.equal(normalizeTimezone('+05:30'), null);
  assert.equal(normalizeTimezone('GMT+5'), null);
  assert.equal(normalizeTimezone('Foo/Bar'), null);
  assert.equal(normalizeTimezone(''), null);
  assert.equal(normalizeTimezone(null), null);
  assert.equal(normalizeTimezone('A/'.padEnd(65, 'b')), null);
});

test('userToday is the member calendar day, falling back to IST', () => {
  const now = at('2026-12-26T20:00:00.000Z'); // 01:30 IST on the 27th, 15:00 in New York
  assert.equal(userToday(now, IST), '2026-12-27');
  assert.equal(userToday(now, NY), '2026-12-26');
  assert.equal(userToday(now, 'UTC'), '2026-12-26');
  assert.equal(userToday(now, 'Pacific/Kiritimati'), '2026-12-27');
  assert.equal(userToday(now, '+05:30'), '2026-12-27', 'invalid zone -> IST default');
  assert.equal(userToday(now, null), '2026-12-27');
  assert.equal(DEFAULT_USER_TIMEZONE, IST);
});

test('userLocalDateTime gives the wall clock, midnight as 00:00', () => {
  assert.deepEqual(userLocalDateTime(at('2026-12-26T20:05:00.000Z'), IST), {
    timezone: IST,
    day: '2026-12-27',
    time: '01:35',
    minutes: 95,
  });
  assert.deepEqual(userLocalDateTime(at('2026-12-26T18:30:00.000Z'), IST), {
    timezone: IST,
    day: '2026-12-27',
    time: '00:00',
    minutes: 0,
  });
  assert.deepEqual(userLocalDateTime(at('2026-12-27T04:59:00.000Z'), NY), {
    timezone: NY,
    day: '2026-12-26',
    time: '23:59',
    minutes: 23 * 60 + 59,
  });
  assert.equal(userLocalDateTime(at('2026-12-26T20:05:00.000Z'), 'nope').timezone, IST);
});

test('startOfUserDay is the local midnight instant', () => {
  assert.equal(startOfUserDay('2026-12-26', IST).toISOString(), '2026-12-25T18:30:00.000Z');
  assert.equal(startOfUserDay('2026-12-26', NY).toISOString(), '2026-12-26T05:00:00.000Z');
  assert.equal(startOfUserDay('2026-07-01', NY).toISOString(), '2026-07-01T04:00:00.000Z');
  assert.equal(startOfUserDay('2026-12-26', 'UTC').toISOString(), '2026-12-26T00:00:00.000Z');
});

test('New York DST: spring-forward and fall-back days', () => {
  // 2026-03-08: 02:00 EST -> 03:00 EDT (a 23-hour day).
  assert.equal(startOfUserDay('2026-03-08', NY).toISOString(), '2026-03-08T05:00:00.000Z');
  assert.equal(startOfUserDay('2026-03-09', NY).toISOString(), '2026-03-09T04:00:00.000Z');
  assert.equal(nextUserMidnight(at('2026-03-08T12:00:00.000Z'), NY).toISOString(), '2026-03-09T04:00:00.000Z');
  assert.equal(nextUserMidnight(at('2026-03-08T06:30:00.000Z'), NY).toISOString(), '2026-03-09T04:00:00.000Z', 'before the jump');
  // 2026-11-01: 02:00 EDT -> 01:00 EST (a 25-hour day).
  assert.equal(startOfUserDay('2026-11-01', NY).toISOString(), '2026-11-01T04:00:00.000Z');
  assert.equal(startOfUserDay('2026-11-02', NY).toISOString(), '2026-11-02T05:00:00.000Z');
  assert.equal(nextUserMidnight(at('2026-11-01T05:30:00.000Z'), NY).toISOString(), '2026-11-02T05:00:00.000Z', 'first 01:30');
  assert.equal(nextUserMidnight(at('2026-11-01T06:30:00.000Z'), NY).toISOString(), '2026-11-02T05:00:00.000Z', 'second 01:30');
  assert.equal(userToday(at('2026-11-02T04:59:59.000Z'), NY), '2026-11-01');
  assert.equal(userToday(at('2026-11-02T05:00:00.000Z'), NY), '2026-11-02');
});

test('London DST: spring-forward and fall-back days', () => {
  // 2026-03-29: 01:00 GMT -> 02:00 BST.
  assert.equal(startOfUserDay('2026-03-29', LONDON).toISOString(), '2026-03-29T00:00:00.000Z');
  assert.equal(startOfUserDay('2026-03-30', LONDON).toISOString(), '2026-03-29T23:00:00.000Z');
  assert.equal(nextUserMidnight(at('2026-03-29T12:00:00.000Z'), LONDON).toISOString(), '2026-03-29T23:00:00.000Z');
  // 2026-10-25: 02:00 BST -> 01:00 GMT.
  assert.equal(startOfUserDay('2026-10-25', LONDON).toISOString(), '2026-10-24T23:00:00.000Z');
  assert.equal(startOfUserDay('2026-10-26', LONDON).toISOString(), '2026-10-26T00:00:00.000Z');
  assert.equal(nextUserMidnight(at('2026-10-25T12:00:00.000Z'), LONDON).toISOString(), '2026-10-26T00:00:00.000Z');
});

test('nextUserMidnight is always strictly after now, even at midnight itself', () => {
  const midnight = startOfUserDay('2026-12-26', NY);
  assert.equal(nextUserMidnight(midnight, NY).toISOString(), startOfUserDay('2026-12-27', NY).toISOString());
});

test('storage day codec is always IST and round-trips', () => {
  assert.equal(startOfStorageDay('2026-12-26').toISOString(), '2026-12-25T18:30:00.000Z');
  assert.equal(storageDayOf(at('2026-12-25T18:30:00.000Z')), '2026-12-26');
  assert.equal(storageDayOf(at('2026-12-26T18:29:59.999Z')), '2026-12-26');
  assert.equal(storageDayOf(null), null);
  for (const day of ['2000-01-01', '2026-03-08', '2026-11-01', '2026-02-28', '2028-02-29', '2099-12-31']) {
    assert.equal(storageDayOf(startOfStorageDay(day)), day, day);
  }
});

test('dayNotBefore never goes back past the latest used day', () => {
  assert.equal(dayNotBefore('2026-12-26', null), '2026-12-26');
  assert.equal(dayNotBefore('2026-12-26', '2026-12-25'), '2026-12-26');
  assert.equal(dayNotBefore('2026-12-26', '2026-12-26'), '2026-12-26');
  assert.equal(dayNotBefore('2026-12-26', '2026-12-27'), '2026-12-27');
});

test('userTimezoneOf: due pending wins, else stored, else default', () => {
  const now = at('2026-12-26T12:00:00.000Z');
  assert.equal(userTimezoneOf(null, now), IST);
  assert.equal(userTimezoneOf({}, now), IST);
  assert.equal(userTimezoneOf({ timezone: 'GMT+5' }, now), IST, 'invalid stored value falls back');
  assert.equal(userTimezoneOf({ timezone: NY }, now), NY);
  const pending = (effectiveAt) => ({ timezone: IST, timezonePending: { timezone: NY, effectiveAt } });
  assert.equal(userTimezoneOf(pending(at('2026-12-26T12:00:01.000Z')), now), IST, 'not yet due');
  assert.equal(userTimezoneOf(pending(at('2026-12-26T12:00:00.000Z')), now), NY, 'due exactly now');
  assert.equal(userTimezoneOf(pending(at('2026-12-25T00:00:00.000Z')), now), NY);
  assert.equal(
    userTimezoneOf({ timezone: IST, timezonePending: { timezone: 'Foo/Bar', effectiveAt: at('2026-12-25T00:00:00.000Z') } }, now),
    IST,
    'an invalid pending zone is never used',
  );
});

test('timezoneFromRequest validates the X-Timezone header', () => {
  assert.equal(timezoneFromRequest({ get: () => ' America/New_York ' }), NY);
  assert.equal(timezoneFromRequest({ get: () => '+05:30' }), null);
  assert.equal(timezoneFromRequest({ headers: { 'x-timezone': LONDON } }), LONDON);
  assert.equal(timezoneFromRequest(undefined), null);
});

const NOW = at('2026-12-26T12:00:00.000Z'); // 17:30 IST, 07:00 New York
const FUTURE = at('2026-12-26T18:30:00.000Z');
const PAST = at('2026-12-26T11:00:00.000Z');

test('planTimezoneUpdate: the first valid report applies at once', () => {
  for (const user of [{}, { timezone: null, timezoneSource: null }, null]) {
    assert.deepEqual(planTimezoneUpdate(user, NY, NOW), {
      $set: { timezone: NY, timezoneSource: 'device', timezoneUpdatedAt: NOW },
    });
  }
  // A stored zone that did not come from the device is replaced, too.
  assert.deepEqual(planTimezoneUpdate({ timezone: IST, timezoneSource: null }, NY, NOW), {
    $set: { timezone: NY, timezoneSource: 'device', timezoneUpdatedAt: NOW },
  });
});

test('planTimezoneUpdate: a later change waits for the next local midnight of the current zone', () => {
  const user = { timezone: IST, timezoneSource: 'device' };
  const update = planTimezoneUpdate(user, NY, NOW);
  assert.deepEqual(update, { $set: { timezonePending: { timezone: NY, effectiveAt: FUTURE } } });
  assert.equal(update.$set.timezonePending.effectiveAt.toISOString(), nextUserMidnight(NOW, IST).toISOString());

  // From New York the wait is New York's midnight, DST-correct.
  const fromNy = planTimezoneUpdate({ timezone: NY, timezoneSource: 'device' }, IST, at('2026-03-08T12:00:00.000Z'));
  assert.equal(fromNy.$set.timezonePending.effectiveAt.toISOString(), '2026-03-09T04:00:00.000Z');
});

test('planTimezoneUpdate: reporting the governing zone cancels a pending change', () => {
  const user = { timezone: IST, timezoneSource: 'device', timezonePending: { timezone: NY, effectiveAt: FUTURE } };
  assert.deepEqual(planTimezoneUpdate(user, IST, NOW), { $unset: { timezonePending: '' } });
});

test('planTimezoneUpdate: only the newest pending zone is kept; a repeat is a no-op', () => {
  const user = { timezone: IST, timezoneSource: 'device', timezonePending: { timezone: NY, effectiveAt: FUTURE } };
  assert.equal(planTimezoneUpdate(user, NY, NOW), null);
  assert.deepEqual(planTimezoneUpdate(user, LONDON, NOW), {
    $set: { timezonePending: { timezone: LONDON, effectiveAt: FUTURE } },
  });
});

test('planTimezoneUpdate: a due pending change is promoted whatever is reported', () => {
  const user = { timezone: IST, timezoneSource: 'device', timezonePending: { timezone: NY, effectiveAt: PAST } };
  const promoted = { $set: { timezone: NY, timezoneSource: 'device', timezoneUpdatedAt: NOW }, $unset: { timezonePending: '' } };
  assert.deepEqual(planTimezoneUpdate(user, NY, NOW), promoted);
  assert.deepEqual(planTimezoneUpdate(user, null, NOW), promoted);
  assert.deepEqual(planTimezoneUpdate(user, 'GMT+5', NOW), promoted);
  // Reporting the old zone after promotion starts a new wait (from New York's midnight).
  const back = planTimezoneUpdate(user, IST, NOW);
  assert.deepEqual(back.$unset, { timezonePending: '' });
  assert.equal(back.$set.timezone, NY);
  assert.equal(back.$set.timezonePending.timezone, IST);
  assert.equal(back.$set.timezonePending.effectiveAt.toISOString(), nextUserMidnight(NOW, NY).toISOString());
});

test('planTimezoneUpdate: a due pending change with an unusable zone is dropped', () => {
  const user = { timezone: IST, timezoneSource: 'device', timezonePending: { timezone: 'Foo/Bar', effectiveAt: PAST } };
  assert.deepEqual(planTimezoneUpdate(user, IST, NOW), { $unset: { timezonePending: '' } });
  assert.deepEqual(planTimezoneUpdate(user, null, NOW), { $unset: { timezonePending: '' } });
});

test('planTimezoneUpdate: invalid or missing reports change nothing', () => {
  const user = { timezone: IST, timezoneSource: 'device' };
  for (const reported of [null, undefined, '', '+05:30', 'GMT+5', 'Foo/Bar', 'x'.repeat(80)]) {
    assert.equal(planTimezoneUpdate(user, reported, NOW), null, String(reported));
    assert.equal(planTimezoneUpdate({}, reported, NOW), null, String(reported));
  }
  assert.equal(planTimezoneUpdate(user, IST, NOW), null, 'same zone, nothing pending');
});
