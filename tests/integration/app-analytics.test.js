import test, { before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import AuthSession from '../../src/models/auth-session.model.js';
import User from '../../src/models/user.model.js';
import UserActivityDay, { ACTIVITY_RETENTION_DAYS } from '../../src/models/user-activity-day.model.js';
import { resetRateLimits } from '../../src/middleware/rate-limit.middleware.js';
import { provisionAdmin } from '../../src/services/admin-provisioning.service.js';
import { recordAppActivity, resetActivityGuard } from '../../src/services/app-activity.service.js';
import { addDays, appAnalytics } from '../../src/services/app-analytics.service.js';
import { startOfBusinessDay } from '../../src/utils/business-date.js';
import { setNow } from '../../src/utils/clock.js';
import { clearTestDb, connectTestDb, disconnectTestDb, login, startTestServer } from '../helpers/test-server.js';

let server;

before(async () => {
  await connectTestDb();
  await UserActivityDay.syncIndexes();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  await AuthSession.deleteMany({});
  resetRateLimits();
  resetActivityGuard();
  setNow(null);
});

afterEach(() => setNow(null));

after(async () => {
  await server.close();
  await disconnectTestDb();
});

// --- helpers ------------------------------------------------------------------

const me = (token, headers) => server.request('GET', '/api/users/me', { token, headers });
const appLogin = async (phone, extra = {}) => {
  const requested = await server.request('POST', '/api/auth/request-otp', { body: { phone } });
  return server.request('POST', '/api/auth/verify-otp', { body: { phone, otp: requested.body.data.devOtp, ...extra } });
};
const userIdOf = (token) => jwt.decode(token).sub;
const rowsFor = (userId) => UserActivityDay.find({ userId }).lean();

/** Activity is written in the background: wait until [check] holds (or fail). */
const eventually = async (check, ms = 3000) => {
  const until = Date.now() + ms;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
};
/** For "nothing was written": give a background write time to land first. */
const settle = () => new Promise((r) => setTimeout(r, 250));

const adminToken = async () => {
  await User.create({
    phone: { raw: '918123260930', normalized: '918123260930' },
    profile: { name: 'Prajwal', email: 'prajwal@gogetfitonline.com' },
    roles: ['user'],
    status: 'active',
  });
  await provisionAdmin({ phone: '918123260930', password: 'bootstrap-pass-123', apply: true });
  const res = await server.request('POST', '/api/auth/admin/login', { body: { email: 'prajwal@gogetfitonline.com', password: 'bootstrap-pass-123' } });
  return res.body.data.token;
};
const analytics = (token) => server.request('GET', '/api/admin/app-analytics', { token });

const seedUser = (n) => User.create({ phone: { raw: `9190000${String(n).padStart(5, '0')}`, normalized: `9190000${String(n).padStart(5, '0')}` }, profile: { name: `U${n}` }, roles: ['user'], status: 'active' });
/** Activity rows written directly: [[userIndex, day, platforms], ...]. */
const seedActivity = (users, rows) =>
  UserActivityDay.insertMany(rows.map(([u, day, platforms = []]) => ({ userId: users[u]._id, day, platforms, expiresAt: new Date(Date.now() + 86400000) })));

// --- login: platform capture ----------------------------------------------------

test('login: the platform is validated, kept on the session, and the login itself is today\'s activity', async () => {
  setNow(new Date('2026-12-23T06:00:00.000Z'));
  const res = await appLogin('9111111111', { platform: 'android' });
  assert.equal(res.status, 201);
  assert.deepEqual(Object.keys(res.body.data).sort(), ['isNewUser', 'token', 'user'], 'login response unchanged');
  const { sid, sub } = jwt.decode(res.body.data.token);
  assert.equal((await AuthSession.findById(sid).lean()).platform, 'android');
  const [row] = await eventually(async () => {
    const rows = await rowsFor(sub);
    assert.equal(rows.length, 1);
    return rows;
  });
  assert.equal(row.day, '2026-12-23');
  assert.deepEqual(row.platforms, ['android']);
  // Retention: 62 days from the start of the IST day.
  assert.equal(row.expiresAt.getTime(), startOfBusinessDay('2026-12-23').getTime() + ACTIVITY_RETENTION_DAYS * 86400000);
});

test('login: an older app without a platform still logs in; an unknown platform is refused', async () => {
  const old = await appLogin('9111111112');
  assert.equal(old.status, 201);
  assert.equal((await AuthSession.findById(jwt.decode(old.body.data.token).sid).lean()).platform, null);
  await eventually(async () => assert.deepEqual((await rowsFor(userIdOf(old.body.data.token)))[0]?.platforms, []));

  const bad = await appLogin('9111111113', { platform: 'windows' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
  assert.equal(await User.countDocuments({ 'phone.normalized': '919111111113' }), 0, 'nothing created');
  assert.equal((await appLogin('9111111114', { platform: 'IOS' })).status, 201, 'case is ignored');
});

// --- recording through existing authenticated requests -----------------------------

test('a returning user (no new login) is recorded by their ordinary requests - one row a day however many requests', async () => {
  setNow(new Date('2026-12-22T06:00:00.000Z'));
  const { token } = await login(server.request, '9111111115');
  const userId = userIdOf(token);
  await eventually(async () => assert.equal((await rowsFor(userId)).length, 1));

  // Next day, same session: only ordinary requests.
  setNow(new Date('2026-12-23T06:00:00.000Z'));
  for (let i = 0; i < 5; i++) assert.equal((await me(token)).status, 200);
  await eventually(async () => assert.deepEqual((await rowsFor(userId)).map((r) => r.day).sort(), ['2026-12-22', '2026-12-23']));
  await settle();
  assert.equal((await rowsFor(userId)).length, 2, 'still one row per day');
});

test('concurrent requests (and several backend instances) still make exactly one row', async () => {
  const user = await seedUser(1);
  // Each call with a fresh guard is what separate processes would do.
  const writes = Array.from({ length: 12 }, () => {
    resetActivityGuard();
    return recordAppActivity(user._id, 'android', { at: new Date('2026-12-23T06:00:00.000Z') });
  });
  writes.push(recordAppActivity(user._id, 'ios', { at: new Date('2026-12-23T06:00:00.000Z') }));
  await Promise.all(writes);
  const rows = await rowsFor(user._id);
  assert.equal(rows.length, 1);
  assert.deepEqual([...rows[0].platforms].sort(), ['android', 'ios'], 'same user on both platforms in one row');
});

test('unauthenticated and Admin Portal requests record no app activity', async () => {
  assert.equal((await server.request('GET', '/api/users/me')).status, 401);
  const admin = await adminToken();
  assert.equal((await analytics(admin)).status, 200);
  assert.equal((await server.request('GET', '/api/admin/me', { token: admin })).status, 200);
  await settle();
  assert.equal(await UserActivityDay.countDocuments({}), 0);
});

test('a session without a platform takes the app\'s validated header once; it never replaces the login platform', async () => {
  const old = (await appLogin('9111111116')).body.data.token;
  const { sid, sub } = jwt.decode(old);
  await eventually(async () => assert.equal((await rowsFor(sub)).length, 1));

  assert.equal((await me(old, { 'X-App-Platform': 'symbian' })).status, 200, 'a bad header never fails the request');
  await settle();
  assert.equal((await AuthSession.findById(sid).lean()).platform, null);

  await me(old, { 'X-App-Platform': 'ios' });
  await eventually(async () => assert.equal((await AuthSession.findById(sid).lean()).platform, 'ios'));
  await eventually(async () => assert.deepEqual((await rowsFor(sub))[0].platforms, ['ios']));

  // A login-named platform is the session's, whatever the header says later.
  const named = (await appLogin('9111111117', { platform: 'android' })).body.data.token;
  await me(named, { 'X-App-Platform': 'ios' });
  await settle();
  assert.equal((await AuthSession.findById(jwt.decode(named).sid).lean()).platform, 'android');
  assert.deepEqual((await rowsFor(jwt.decode(named).sub))[0].platforms, ['android']);
});

test('the user id always comes from the token, never from the request', async () => {
  const { token } = await login(server.request, '9111111118');
  const other = await seedUser(2);
  await server.request('GET', `/api/users/me?userId=${other._id}`, { token, headers: { 'X-User-Id': String(other._id) } });
  await settle();
  assert.equal((await rowsFor(other._id)).length, 0);
  assert.equal((await rowsFor(userIdOf(token))).length, 1);
});

test('a failed activity write never fails the request, and is retried by a later one', async (t) => {
  const { token } = await login(server.request, '9111111119');
  const userId = userIdOf(token);
  await eventually(async () => assert.equal((await rowsFor(userId)).length, 1));
  await UserActivityDay.deleteMany({});
  resetActivityGuard();

  const original = UserActivityDay.updateOne.bind(UserActivityDay);
  const broken = t.mock.method(UserActivityDay, 'updateOne', async () => {
    throw new Error('database unavailable');
  });
  assert.equal((await me(token)).status, 200, 'the request succeeds');
  await eventually(async () => assert.ok(broken.mock.callCount() >= 1));
  await settle();
  broken.mock.mockImplementation(original);

  assert.equal((await me(token)).status, 200);
  await eventually(async () => assert.equal((await rowsFor(userId)).length, 1, 'the next request wrote it'));
});

test('IST day boundary: 18:29:59 UTC is still the previous day; 18:30 UTC is the next', async () => {
  const user = await seedUser(3);
  await recordAppActivity(user._id, 'android', { at: new Date('2026-12-22T18:29:59.000Z') });
  await recordAppActivity(user._id, 'android', { at: new Date('2026-12-22T18:30:00.000Z') });
  assert.deepEqual((await rowsFor(user._id)).map((r) => r.day).sort(), ['2026-12-22', '2026-12-23']);

  const admin = await adminToken();
  setNow(new Date('2026-12-22T18:29:59.000Z'));
  assert.equal((await analytics(admin)).body.data.today, '2026-12-22');
  setNow(new Date('2026-12-22T18:30:00.000Z'));
  const after = (await analytics(admin)).body.data;
  assert.equal(after.today, '2026-12-23');
  assert.equal(after.dau, 1);
});

// --- the analytics endpoint ------------------------------------------------------

test('admin only: members, coaches and clients get 403; no token gets 401', async () => {
  for (const roles of [['user'], ['user', 'client'], ['user', 'coach']]) {
    const u = await User.create({ phone: { raw: `91955${roles.length}00000${roles[1]?.length ?? 0}`, normalized: `91955${roles.length}00000${roles[1]?.length ?? 0}` }, profile: { name: 'M' }, roles, status: 'active' });
    const token = jwt.sign({ sub: String(u._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    assert.equal((await analytics(token)).status, 403, roles.join('+'));
  }
  assert.equal((await analytics()).status, 401);
});

test('empty: zeros, and still one / seven / thirty dated points', async () => {
  setNow(new Date('2026-12-23T06:00:00.000Z'));
  const d = (await analytics(await adminToken())).body.data;
  assert.equal(d.timezone, 'Asia/Kolkata');
  assert.equal(d.today, '2026-12-23');
  assert.deepEqual([d.dau, d.wau, d.mau], [0, 0, 0]);
  assert.deepEqual(d.platform, { android: 0, ios: 0 });
  assert.equal(d.registeredUsers, 1, 'the admin account');
  assert.deepEqual(d.series.dau, [{ date: '2026-12-23', activeUsers: 0 }]);
  assert.equal(d.series.wau.length, 7);
  assert.equal(d.series.mau.length, 30);
  assert.equal(d.series.wau[0].date, '2026-12-17');
  assert.equal(d.series.mau[0].date, '2026-11-24');
});

test('DAU / WAU / MAU are distinct users over rolling windows - never sums of days', async () => {
  const TODAY = '2026-12-23';
  setNow(new Date(`${TODAY}T06:00:00.000Z`));
  const users = await Promise.all([0, 1, 2, 3, 4].map(seedUser));
  const day = (n) => addDays(TODAY, -n);
  await seedActivity(users, [
    // u0: every day of the last 10 - one user, however many days.
    ...Array.from({ length: 10 }, (_, n) => [0, day(n), ['android']]),
    // u1: today on both platforms.
    [1, day(0), ['android', 'ios']],
    // u2: 8 days ago (in MAU, outside today's WAU), iOS.
    [2, day(8), ['ios']],
    // u3: 30 days ago - outside today's MAU, inside the first MAU point's window.
    [3, day(30), ['android']],
    // u4: 59 days ago - outside every window; an older app (no platform).
    [4, day(59), []],
  ]);
  const admin = await adminToken();
  const d = (await analytics(admin)).body.data;

  assert.equal(d.dau, 2, 'u0 and u1');
  assert.equal(d.wau, 2);
  assert.equal(d.mau, 3, 'u0, u1, u2');
  assert.deepEqual(d.platform, { android: 2, ios: 2 }, 'u1 counts on both; android + ios > MAU is expected');
  assert.equal(d.registeredUsers, 6, 'every account, not activity');

  // The KPIs are the charts' last points.
  assert.equal(d.series.dau.at(-1).activeUsers, d.dau);
  assert.equal(d.series.wau.at(-1).activeUsers, d.wau);
  assert.equal(d.series.mau.at(-1).activeUsers, d.mau);

  // Each point is its own window, checked by brute force against the rows.
  const rows = await UserActivityDay.find({}).lean();
  const distinct = (from, to) => new Set(rows.filter((r) => r.day >= from && r.day <= to).map((r) => String(r.userId))).size;
  for (const [metric, size] of [['wau', 7], ['mau', 30]]) {
    for (const p of d.series[metric]) assert.equal(p.activeUsers, distinct(addDays(p.date, -(size - 1)), p.date), `${metric} ${p.date}`);
  }
  // Not sums: u0 alone is active 7 days of today's week.
  const summed = rows.filter((r) => r.day >= day(6) && r.day <= TODAY).length;
  assert.equal(summed, 8);
  assert.equal(d.wau, 2);
  // First MAU point (2026-11-24) covers 2026-10-26..2026-11-24: only u3.
  assert.equal(d.series.mau[0].activeUsers, 1);
});

test('indexes: unique user+day, day, and the TTL on expiresAt', async () => {
  const indexes = await UserActivityDay.collection.indexes();
  const byName = Object.fromEntries(indexes.map((i) => [i.name, i]));
  assert.deepEqual(byName.uniq_user_day.key, { userId: 1, day: 1 });
  assert.equal(byName.uniq_user_day.unique, true);
  assert.deepEqual(byName.activity_day.key, { day: 1 });
  assert.deepEqual(byName.activity_ttl.key, { expiresAt: 1 });
  assert.equal(byName.activity_ttl.expireAfterSeconds, 0);
  const user = new mongoose.Types.ObjectId();
  await UserActivityDay.create({ userId: user, day: '2026-12-23', expiresAt: new Date() });
  await assert.rejects(UserActivityDay.create({ userId: user, day: '2026-12-23', expiresAt: new Date() }), /E11000/);
});

test('the service and the endpoint agree', async () => {
  setNow(new Date('2026-12-23T06:00:00.000Z'));
  const users = await Promise.all([10, 11].map(seedUser));
  await seedActivity(users, [[0, '2026-12-23', ['ios']], [1, '2026-12-20', ['android']]]);
  const admin = await adminToken();
  assert.deepEqual((await analytics(admin)).body.data, JSON.parse(JSON.stringify(await appAnalytics())));
});
