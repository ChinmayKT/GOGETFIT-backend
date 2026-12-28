import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';

import User from '../../src/models/user.model.js';
import { nextUserMidnight, startOfStorageDay, userToday } from '../../src/utils/user-timezone.js';
import { clearTestDb, connectTestDb, disconnectTestDb, seedActivePlan, startTestServer } from '../helpers/test-server.js';

/**
 * X-Timezone over HTTP: the member's zone is learned from the app's header
 * under the change policy, and every authenticated response tells the app
 * the governing zone and its today (X-User-Timezone / X-User-Today).
 */

const NY = 'America/New_York';
const LONDON = 'Europe/London';
const IST = 'Asia/Kolkata';
const PORTAL = 'http://localhost:5173';

let server;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });

const seedUser = (phone, extra = {}) =>
  User.create({ phone: { raw: phone, normalized: phone }, profile: { name: `User ${phone}` }, roles: ['user'], status: 'active', ...extra });

const me = (token, headers = {}) => server.request('GET', '/api/users/me', { token, headers });

/** The timezone write runs in the background: poll until [check] holds. */
const eventually = async (id, check, ms = 3000) => {
  const until = Date.now() + ms;
  let doc;
  while (Date.now() < until) {
    doc = await User.findById(id).lean();
    if (check(doc)) return doc;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timezone write never landed: ${JSON.stringify({ timezone: doc?.timezone, pending: doc?.timezonePending })}`);
};

/** Lets any background write finish before asserting that nothing changed. */
const settle = () => new Promise((r) => setTimeout(r, 150));

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(clearTestDb);

after(async () => {
  await server.close();
  await disconnectTestDb();
});

test('a member with no zone gets the IST default in headers and JSON', async () => {
  const user = await seedUser('919000000001');
  const res = await me(tokenFor(user));

  assert.equal(res.status, 200);
  assert.equal(res.headers['x-user-timezone'], IST);
  assert.equal(res.headers['x-user-today'], userToday(new Date(), IST));
  assert.equal(res.body.data.user.timezone, IST);
});

test('the first X-Timezone applies at once and is saved', async () => {
  const user = await seedUser('919000000002');
  const res = await me(tokenFor(user), { 'X-Timezone': NY });

  assert.equal(res.status, 200);
  assert.equal(res.headers['x-user-timezone'], NY);
  assert.equal(res.headers['x-user-today'], userToday(new Date(), NY));
  assert.match(res.headers['x-user-today'], /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(res.body.data.user.timezone, NY, 'public user JSON carries the zone');

  const saved = await eventually(user._id, (d) => d.timezone === NY);
  assert.equal(saved.timezoneSource, 'device');
  assert.ok(saved.timezoneUpdatedAt instanceof Date);
  assert.equal(saved.timezonePending, undefined);
});

test('a later, different zone becomes pending until the next local midnight', async () => {
  const user = await seedUser('919000000003', { timezone: IST, timezoneSource: 'device' });
  const before = new Date();
  const res = await me(tokenFor(user), { 'X-Timezone': NY });
  const after = new Date();

  assert.equal(res.status, 200);
  assert.equal(res.headers['x-user-timezone'], IST, 'not switched mid-day');
  assert.equal(res.body.data.user.timezone, IST);

  const saved = await eventually(user._id, (d) => d.timezonePending?.timezone === NY);
  assert.equal(saved.timezone, IST);
  const effectiveAt = saved.timezonePending.effectiveAt.getTime();
  const expected = [nextUserMidnight(before, IST).getTime(), nextUserMidnight(after, IST).getTime()];
  assert.ok(expected.includes(effectiveAt), 'effectiveAt is the next IST midnight');
  assert.ok(effectiveAt > after.getTime());

  // Reporting the governing zone again cancels it.
  await me(tokenFor(user), { 'X-Timezone': IST });
  await eventually(user._id, (d) => d.timezonePending === undefined || d.timezonePending === null);
});

test('a pending change that is due governs at once and is persisted', async () => {
  const user = await seedUser('919000000004', {
    timezone: IST,
    timezoneSource: 'device',
    timezonePending: { timezone: LONDON, effectiveAt: new Date(Date.now() - 60_000) },
  });
  const res = await me(tokenFor(user));

  assert.equal(res.headers['x-user-timezone'], LONDON);
  assert.equal(res.headers['x-user-today'], userToday(new Date(), LONDON));
  assert.equal(res.body.data.user.timezone, LONDON);
  const saved = await eventually(user._id, (d) => d.timezone === LONDON);
  assert.ok(!saved.timezonePending);
});

test('an invalid header is ignored without error and falls back to stored / default', async () => {
  const fresh = await seedUser('919000000005');
  const stored = await seedUser('919000000006', { timezone: NY, timezoneSource: 'device' });

  for (const bad of ['+05:30', 'GMT+5', 'Foo/Bar', 'x'.repeat(80)]) {
    const a = await me(tokenFor(fresh), { 'X-Timezone': bad });
    assert.equal(a.status, 200, bad);
    assert.equal(a.headers['x-user-timezone'], IST, bad);
    const b = await me(tokenFor(stored), { 'X-Timezone': bad });
    assert.equal(b.status, 200, bad);
    assert.equal(b.headers['x-user-timezone'], NY, bad);
    assert.equal(b.headers['x-user-today'], userToday(new Date(), NY));
  }
  await settle();
  const f = await User.findById(fresh._id).lean();
  assert.equal(f.timezone, null);
  assert.equal(f.timezoneSource, null);
  const s = await User.findById(stored._id).lean();
  assert.equal(s.timezone, NY);
  assert.ok(!s.timezonePending);
});

test('the header only ever changes the authenticated user', async () => {
  const caller = await seedUser('919000000007');
  const other = await seedUser('919000000008');

  await me(tokenFor(caller), { 'X-Timezone': NY });
  await eventually(caller._id, (d) => d.timezone === NY);
  await settle();
  const untouched = await User.findById(other._id).lean();
  assert.equal(untouched.timezone, null);
  assert.equal(untouched.timezoneSource, null);

  // Unauthenticated requests write nothing and get no zone headers.
  const anon = await server.request('GET', '/api/users/me', { headers: { 'X-Timezone': LONDON } });
  assert.equal(anon.status, 401);
  assert.equal(anon.headers['x-user-timezone'], undefined);
});

test('verify-otp with X-Timezone sets a new member\'s zone, in the response too', async () => {
  const phone = '9111111111';
  const requested = await server.request('POST', '/api/auth/request-otp', { body: { phone } });
  const otp = requested.body.data.devOtp;
  const verified = await server.request('POST', '/api/auth/verify-otp', { body: { phone, otp }, headers: { 'X-Timezone': NY } });

  assert.equal(verified.status, 201);
  assert.equal(verified.body.data.user.timezone, NY);
  const saved = await User.findOne({ 'phone.normalized': '919111111111' }).lean();
  assert.equal(saved.timezone, NY);
  assert.equal(saved.timezoneSource, 'device');

  // Without the header a login changes nothing.
  const p2 = '9222222222';
  const r2 = await server.request('POST', '/api/auth/request-otp', { body: { phone: p2 } });
  const v2 = await server.request('POST', '/api/auth/verify-otp', { body: { phone: p2, otp: r2.body.data.devOtp }, headers: { 'X-Timezone': 'GMT+5' } });
  assert.equal(v2.status, 201);
  assert.equal(v2.body.data.user.timezone, IST);
  assert.equal((await User.findOne({ 'phone.normalized': '919222222222' }).lean()).timezone, null);
});

test('CORS: preflight allows X-Timezone, responses expose the zone headers', async () => {
  const preflight = await server.request('OPTIONS', '/api/users/me', {
    headers: { Origin: PORTAL, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization,x-timezone' },
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers['access-control-allow-headers'], /(^|,)X-Timezone(,|$)/);

  const user = await seedUser('919000000009');
  const res = await me(tokenFor(user), { Origin: PORTAL });
  assert.equal(res.status, 200);
  const exposed = res.headers['access-control-expose-headers'].split(',').map((h) => h.trim());
  assert.ok(exposed.includes('X-User-Timezone'));
  assert.ok(exposed.includes('X-User-Today'));
});

test('enrollment responses add yyyy-mm-dd startDay / endDay beside the instants', async () => {
  const user = await seedUser('919000000010', { timezone: NY, timezoneSource: 'device' });
  await seedActivePlan(user, { startDate: startOfStorageDay('2026-12-27'), endDate: startOfStorageDay('2027-03-20') });

  const res = await server.request('GET', '/api/users/me/enrollments', { token: tokenFor(user) });
  assert.equal(res.status, 200);
  const [enrollment] = res.body.data.enrollments;
  assert.equal(enrollment.startDate, '2026-12-26T18:30:00.000Z', 'existing instant unchanged');
  assert.equal(enrollment.endDate, '2027-03-19T18:30:00.000Z');
  assert.equal(enrollment.startDay, '2026-12-27', 'decoded in IST storage, not the member zone');
  assert.equal(enrollment.endDay, '2027-03-20');

  const admin = await seedUser('919000000011', { roles: ['user', 'admin'] });
  const list = await server.request('GET', '/api/admin/enrolled-clients', { token: tokenFor(admin) });
  assert.equal(list.status, 200);
  const row = list.body.data.items?.[0] ?? list.body.data.enrolledClients?.[0] ?? list.body.data.clients?.[0];
  assert.ok(row, `admin list row: ${JSON.stringify(Object.keys(list.body.data))}`);
  assert.equal(row.startDay, '2026-12-27');
  assert.equal(row.endDay, '2027-03-20');
  const detail = await server.request('GET', `/api/admin/enrolled-clients/${row.id}`, { token: tokenFor(admin) });
  assert.equal(detail.status, 200);
  const d = detail.body.data.enrolledClient ?? detail.body.data;
  assert.equal(d.startDay, '2026-12-27');
  assert.equal(d.endDay, '2027-03-20');
});

test('a not-yet-started enrollment has null day keys', async () => {
  const user = await seedUser('919000000012');
  await seedActivePlan(user, { hasStarted: false, startDate: null, endDate: null });
  const res = await server.request('GET', '/api/users/me/enrollments', { token: tokenFor(user) });
  assert.equal(res.status, 200);
  const [enrollment] = res.body.data.enrollments;
  assert.equal(enrollment.startDay, null);
  assert.equal(enrollment.endDay, null);
});

test('admin user and client responses carry the member timezone', async () => {
  const admin = await seedUser('919000000020', { roles: ['user', 'admin'] });
  const traveller = await seedUser('919000000021', {
    timezone: IST,
    timezoneSource: 'device',
    timezonePending: { timezone: NY, effectiveAt: new Date(Date.now() - 60_000) },
  });
  const fresh = await seedUser('919000000022');
  const token = tokenFor(admin);

  const one = await server.request('GET', `/api/admin/users/${traveller._id}`, { token });
  assert.equal(one.status, 200);
  assert.equal(one.body.data.user.timezone, NY, 'a due pending change governs');
  assert.equal(one.body.data.user.timezoneSource, 'device');
  const other = await server.request('GET', `/api/admin/users/${fresh._id}`, { token });
  assert.equal(other.body.data.user.timezone, IST, 'default when none reported');
  assert.equal(other.body.data.user.timezoneSource, null);

  const list = await server.request('GET', '/api/admin/users?pageSize=100', { token });
  const row = list.body.data.users.find((u) => u.id === String(traveller._id));
  assert.equal(row.timezone, NY);

  await seedActivePlan(traveller);
  const clients = await server.request('GET', '/api/admin/enrolled-clients', { token });
  const c = (clients.body.data.items ?? clients.body.data.enrolledClients ?? clients.body.data.clients)[0];
  assert.equal(c.client.timezone, NY);
  assert.equal(c.client.timezoneSource, 'device');
  const detail = await server.request('GET', `/api/admin/enrolled-clients/${c.id}`, { token });
  assert.equal(detail.body.data.enrolledClient.client.timezone, NY);
});
