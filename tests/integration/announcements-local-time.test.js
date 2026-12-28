import test, { before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { randomUUID } from 'node:crypto';

import jwt from 'jsonwebtoken';

import AuthSession from '../../src/models/auth-session.model.js';
import User from '../../src/models/user.model.js';
import { AnnouncementUserState } from '../../src/models/announcement.model.js';
import { resetRateLimits } from '../../src/middleware/rate-limit.middleware.js';
import { resetActivityGuard } from '../../src/services/app-activity.service.js';
import { openSession } from '../../src/services/auth-session.service.js';
import { setNow } from '../../src/utils/clock.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * scheduleMode 'localTime' end to end: the admin sets 17:00-18:00 on a day
 * range; each member sees it at 5-6 PM on their OWN clock (req.timezone).
 */

// 10:00 IST on 15 Dec 2026 (New York and London are on standard time: UTC-5 / UTC+0).
const NOW = new Date('2026-12-15T04:30:00.000Z');
const WINDOW = { startDay: '2026-12-15', endDay: '2026-12-17', startTime: '17:00', endTime: '18:00' };
// 17:00 local on 15 Dec, written in UTC.
const IST_17 = '2026-12-15T11:30:00.000Z';
const LON_17 = '2026-12-15T17:00:00.000Z';
const NY_17 = '2026-12-15T22:00:00.000Z';

let server;
let adminToken;
let seq = 0;

const legacyToken = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const seedUser = (roles = ['user'], extra = {}) => {
  seq += 1;
  const phone = `9172000${String(seq).padStart(5, '0')}`;
  return User.create({ phone: { raw: phone, normalized: phone }, profile: { name: `L${seq}` }, roles, status: 'active', ...extra });
};
/** An app member whose stored zone is [timezone] (null = never reported: Asia/Kolkata). */
const member = async (timezone) => {
  const user = await seedUser(['user'], timezone ? { timezone, timezoneSource: 'device' } : {});
  const { token } = await openSession(user, { kind: 'app', platform: 'android' });
  return { user, token };
};

const BODY = {
  name: 'Evening offer',
  type: 'feature',
  badgeLabel: 'New',
  badgeColor: 'green',
  title: 'Hello',
  message: 'World',
  buttonLayout: 'one',
  primaryText: 'OK',
  primaryAction: { type: 'dismiss', target: '' },
  secondaryText: '',
  secondaryAction: { type: 'dismiss', target: '' },
  audience: 'all',
  frequency: 'everyOpen',
  timezone: 'Asia/Kolkata',
  priority: 'normal',
  state: 'published',
  scheduleMode: 'localTime',
  localWindow: WINDOW,
};

const req = (method, url, opts = {}) => server.request(method, url, { token: adminToken, ...opts });
const create = (body = {}) => req('POST', '/api/admin/announcements', { body: { ...BODY, ...body } });
const created = async (body) => {
  const res = await create(body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data.announcement;
};
const activeRes = (token, headers) => server.request('GET', '/api/announcements/active', { token, headers });
const activeIds = async (token, headers) => {
  const res = await activeRes(token, headers);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data.announcements.map((a) => a.id);
};
const event = (token, id, type) =>
  server.request('POST', `/api/announcements/${id}/events`, { token, body: { eventId: randomUUID(), type, sessionId: randomUUID() } });
const at = (iso) => setNow(new Date(iso));
const plus = (iso, minutes) => new Date(Date.parse(iso) + minutes * 60000).toISOString();

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await Promise.all([clearTestDb(), AuthSession.deleteMany({})]);
  resetRateLimits();
  resetActivityGuard();
  setNow(NOW);
  adminToken = legacyToken(await seedUser(['user', 'admin']));
});

afterEach(() => setNow(null));

after(async () => {
  await server.close();
  await disconnectTestDb();
});

test('create: localTime stores the window, derives the UTC envelope, status follows the envelope', async () => {
  const a = await created({ startsAt: '2020-01-01T00:00:00Z', endsAt: '2020-01-02T00:00:00Z' });
  assert.equal(a.scheduleMode, 'localTime');
  assert.deepEqual(a.localWindow, WINDOW);
  assert.equal(a.startsAt, '2026-12-15T03:00:00.000Z', 'opens at 17:00 UTC+14; supplied dates are replaced');
  assert.equal(a.endsAt, '2026-12-18T06:00:00.000Z', 'closes at 18:00 UTC-12 on endDay');
  assert.equal(a.status, 'active', 'active somewhere in the world (envelope)');
  assert.equal((await req('DELETE', `/api/admin/announcements/${a.id}`)).status, 409, 'live envelope blocks delete');

  // An absolute one is unchanged: no window.
  const abs = await created({ scheduleMode: undefined, localWindow: undefined, startsAt: NOW.toISOString(), endsAt: '2026-12-20T00:00:00Z' });
  assert.equal(abs.scheduleMode, 'absolute');
  assert.equal(abs.localWindow, null);
  assert.equal(abs.startsAt, NOW.toISOString());

  // Before the envelope: scheduled; after it: expired.
  const later = await created({ localWindow: { ...WINDOW, startDay: '2026-12-20', endDay: '2026-12-20' } });
  assert.equal(later.status, 'scheduled');
  at('2026-12-18T06:00:00.000Z');
  assert.equal((await req('GET', `/api/admin/announcements/${a.id}`)).body.data.announcement.status, 'expired');
});

test('validate: bad windows, overnight windows, publish without a window, ended windows are refused', async () => {
  const bad = [
    { localWindow: { ...WINDOW, endTime: '16:00' } },
    { localWindow: { ...WINDOW, startTime: '23:00', endTime: '01:00' } },
    { localWindow: { ...WINDOW, endDay: '2026-12-14' } },
    { localWindow: { ...WINDOW, startTime: '7pm' } },
    { localWindow: null },
    { localWindow: { ...WINDOW, startDay: '2026-12-01', endDay: '2026-12-02' } },
    { scheduleMode: 'wallclock' },
  ];
  for (const body of bad) {
    const res = await create(body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  // A draft may leave the window empty.
  const draft = await created({ state: 'draft', localWindow: null });
  assert.equal(draft.startsAt, null);
  assert.equal((await req('POST', `/api/admin/announcements/${draft.id}/publish`)).status, 400);

  // PATCH: a new window moves the envelope; switching to absolute drops the window.
  const a = await created({});
  const moved = await req('PATCH', `/api/admin/announcements/${a.id}`, { body: { localWindow: { ...WINDOW, endDay: '2026-12-20' } } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.data.announcement.endsAt, '2026-12-21T06:00:00.000Z');
  const abs = await req('PATCH', `/api/admin/announcements/${a.id}`, {
    body: { scheduleMode: 'absolute', startsAt: NOW.toISOString(), endsAt: '2026-12-16T00:00:00Z' },
  });
  assert.equal(abs.status, 200, JSON.stringify(abs.body));
  assert.equal(abs.body.data.announcement.localWindow, null);
  assert.equal(abs.body.data.announcement.endsAt, '2026-12-16T00:00:00.000Z');
});

test('list date filter: a localTime announcement covers exactly its own day range', async () => {
  const a = await created({ name: 'Local' });
  const names = async (date) => (await req('GET', `/api/admin/announcements?date=${date}`)).body.data.announcements.map((r) => r.name);
  // The envelope starts on 15 Dec 08:30 IST and ends 18 Dec 11:30 IST; the window is 15-17 Dec.
  assert.deepEqual(await names('2026-12-14'), []);
  assert.deepEqual(await names('2026-12-15'), ['Local']);
  assert.deepEqual(await names('2026-12-17'), ['Local']);
  assert.deepEqual(await names('2026-12-18'), [], 'not the envelope\'s extra day');
  assert.ok(a.id);
});

test('active: each member sees it at 5-6 PM on their own clock (India, London, New York, header zone)', async () => {
  const a = await created({});
  const india = await member(null); // never reported a zone: Asia/Kolkata
  const london = await member('Europe/London');
  const ny = await member('America/New_York');
  const fresh = await member(null); // reports its zone with X-Timezone on this request
  const headers = { 'X-Timezone': 'America/New_York' };

  const who = async () => ({
    india: (await activeIds(india.token)).includes(a.id),
    london: (await activeIds(london.token)).includes(a.id),
    ny: (await activeIds(ny.token)).includes(a.id),
    fresh: (await activeIds(fresh.token, headers)).includes(a.id),
  });

  at(plus(IST_17, -1));
  assert.deepEqual(await who(), { india: false, london: false, ny: false, fresh: false }, '16:59 IST');
  at(IST_17);
  assert.deepEqual(await who(), { india: true, london: false, ny: false, fresh: false }, '17:00 IST');
  at(plus(IST_17, 59));
  assert.deepEqual(await who(), { india: true, london: false, ny: false, fresh: false }, '17:59 IST');
  at(plus(IST_17, 60));
  assert.deepEqual(await who(), { india: false, london: false, ny: false, fresh: false }, '18:00 IST');
  at(LON_17);
  assert.deepEqual(await who(), { india: false, london: true, ny: false, fresh: false }, '17:00 London');
  at(NY_17);
  assert.deepEqual(await who(), { india: false, london: false, ny: true, fresh: true }, '17:00 New York');

  // The card's endsAt is the end of THIS member's window today, not the envelope.
  const res = await activeRes(ny.token);
  assert.equal(res.body.data.announcements[0].endsAt, '2026-12-15T23:00:00.000Z');
  at(IST_17);
  assert.equal((await activeRes(india.token)).body.data.announcements[0].endsAt, '2026-12-15T12:30:00.000Z');

  // Last day (17 Dec) still shows; 18 Dec does not.
  at('2026-12-17T22:30:00.000Z');
  assert.equal((await who()).ny, true);
  at('2026-12-18T22:30:00.000Z');
  assert.equal((await who()).ny, false);
});

test('events: impressions only inside the member\'s window; taps from their first opening to 24 h after their last closing', async () => {
  const a = await created({});
  const ny = await member('America/New_York');
  at(IST_17); // 06:30 in New York
  assert.equal((await event(ny.token, a.id, 'impression')).status, 404);
  assert.equal((await event(ny.token, a.id, 'primaryClick')).status, 404, 'before New York\'s first opening');
  at(NY_17);
  assert.equal((await event(ny.token, a.id, 'impression')).status, 201);
  at(plus(NY_17, 90)); // 18:30 New York: impression refused, tap still accepted (grace)
  assert.equal((await event(ny.token, a.id, 'impression')).status, 404);
  assert.equal((await event(ny.token, a.id, 'primaryClick')).status, 201);
  // New York's last closing: 17 Dec 18:00 EST = 23:00Z; grace 24 h.
  at('2026-12-18T22:59:00.000Z');
  assert.equal((await event(ny.token, a.id, 'secondaryClick')).status, 201);
  at('2026-12-18T23:00:00.000Z');
  assert.equal((await event(ny.token, a.id, 'secondaryClick')).status, 404);
});

test('oncePerDay: a localTime announcement turns over at the member\'s own midnight', async () => {
  // All day (00:00-23:59) so only the day decides.
  const a = await created({ frequency: 'oncePerDay', localWindow: { ...WINDOW, startTime: '00:00', endTime: '23:59' } });
  const ny = await member('America/New_York');
  at('2026-12-16T03:00:00.000Z'); // 22:00 on 15 Dec in New York, already 16 Dec in India
  assert.deepEqual(await activeIds(ny.token), [a.id]);
  assert.equal((await event(ny.token, a.id, 'impression')).status, 201);
  const state = await AnnouncementUserState.findOne({ announcementId: a.id }).lean();
  assert.equal(state.lastSeenDay, '2026-12-15', 'the member\'s day, not IST\'s');
  at('2026-12-16T04:58:00.000Z'); // 23:58 on 15 Dec in New York
  assert.deepEqual(await activeIds(ny.token), []);
  at('2026-12-16T05:00:00.000Z'); // 00:00 on 16 Dec in New York
  assert.deepEqual(await activeIds(ny.token), [a.id]);

  // An absolute oncePerDay keeps the announcement timezone (IST): unchanged.
  const abs = await created({
    name: 'Absolute', frequency: 'oncePerDay', scheduleMode: 'absolute', localWindow: null,
    startsAt: NOW.toISOString(), endsAt: '2026-12-20T00:00:00Z',
  });
  at('2026-12-16T05:00:00.000Z'); // 10:30 IST 16 Dec
  assert.equal((await event(ny.token, abs.id, 'impression')).status, 201);
  const absState = await AnnouncementUserState.findOne({ announcementId: abs.id }).lean();
  assert.equal(absState.lastSeenDay, '2026-12-16');
  at('2026-12-16T18:29:00.000Z'); // 23:59 IST 16 Dec
  assert.ok(!(await activeIds(ny.token)).includes(abs.id));
  at('2026-12-16T18:30:00.000Z'); // 00:00 IST 17 Dec (still 16 Dec in New York)
  assert.ok((await activeIds(ny.token)).includes(abs.id));
});

test('priority override unchanged: important keeps showing (inside the window) until acknowledged', async () => {
  const a = await created({ frequency: 'oncePerUser', priority: 'important' });
  const india = await member('Asia/Kolkata');
  at(IST_17);
  assert.equal((await event(india.token, a.id, 'impression')).status, 201);
  assert.deepEqual(await activeIds(india.token), [a.id], 'seen, not acknowledged');
  at(plus(IST_17, 60));
  assert.deepEqual(await activeIds(india.token), [], 'outside the window');
  at('2026-12-16T11:45:00.000Z'); // 17:15 IST next day
  assert.deepEqual(await activeIds(india.token), [a.id]);
  assert.equal((await event(india.token, a.id, 'primaryClick')).status, 201);
  assert.deepEqual(await activeIds(india.token), []);
});
