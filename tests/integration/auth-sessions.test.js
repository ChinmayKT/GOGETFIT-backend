import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';

import AuthSession from '../../src/models/auth-session.model.js';
import CallRequest from '../../src/models/call-request.model.js';
import CartItem from '../../src/models/cart-item.model.js';
import Coach from '../../src/models/coach.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import RevokedToken from '../../src/models/revoked-token.model.js';
import User from '../../src/models/user.model.js';
import { resetRateLimits } from '../../src/middleware/rate-limit.middleware.js';
import { provisionAdmin } from '../../src/services/admin-provisioning.service.js';
import { authenticateToken, openSession, revokeCurrentSession } from '../../src/services/auth-session.service.js';
import {
  clearTestDb,
  connectTestDb,
  disconnectTestDb,
  login,
  skipOtpCooldown,
  startTestServer,
} from '../helpers/test-server.js';

/**
 * Customers: one phone per account, no expiry - valid until logout, another
 * phone's login, or the account is blocked. Coaches: any number of phones,
 * each valid until it logs out or the account is blocked. Admin Portal: any
 * number of browsers, 30-day expiry.
 */

let server;

const PHONE = '9111111111';
const NORMALIZED = '919111111111';
const DAY_S = 24 * 60 * 60;

const COACH_PHONE = '9222222222';
const COACH_NORMALIZED = '919222222222';

const me = (token) => server.request('GET', '/api/users/me', { token });
/** The account's active app session id, or null. */
const activePointer = async (normalized) => {
  const user = await User.findOne({ 'phone.normalized': normalized }).lean();
  return user?.activeAppSessionId ? String(user.activeAppSessionId) : null;
};
const logout = (token) => server.request('POST', '/api/auth/logout', { token });

/** A second OTP login for the same phone - another device. */
const loginAgain = async () => {
  await skipOtpCooldown(NORMALIZED);
  return login(server.request, PHONE);
};

before(async () => {
  await connectTestDb();
  await Promise.all([CallRequest.syncIndexes(), RevokedToken.syncIndexes()]);
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  await Promise.all([AuthSession.deleteMany({}), RevokedToken.deleteMany({}), CallRequest.deleteMany({})]);
  resetRateLimits();
});

after(async () => {
  await server.close();
  await disconnectTestDb();
});

test('an OTP login token has no expiry and is still accepted after 30 days', async () => {
  const { token } = await login(server.request, PHONE);
  const claims = jwt.decode(token);
  assert.equal(claims.exp, undefined, 'no exp claim');
  assert.ok(claims.sid, 'names its device session');

  // 31 days, and a year, from now: the signature still verifies.
  for (const days of [31, 365]) {
    const clockTimestamp = Math.floor(Date.now() / 1000) + days * DAY_S;
    assert.doesNotThrow(() => jwt.verify(token, process.env.JWT_SECRET, { clockTimestamp }));
    const auth = await authenticateToken(token, new Date(Date.now() + days * DAY_S * 1000));
    assert.equal(auth.sessionId, claims.sid);
  }
  assert.equal((await me(token)).status, 200);
});

test('the same token keeps working across app restarts (request after request)', async () => {
  const { token } = await login(server.request, PHONE);
  for (let i = 0; i < 3; i++) {
    assert.equal((await me(token)).status, 200, `restore ${i + 1}`);
  }
});

test('logout revokes this device: 401 SESSION_REVOKED from then on, and logout is idempotent', async () => {
  const { token } = await login(server.request, PHONE);
  const out = await logout(token);
  assert.equal(out.status, 200);
  assert.equal(out.body.message, 'Logged out');

  const after = await me(token);
  assert.equal(after.status, 401);
  assert.equal(after.body.error.code, 'SESSION_REVOKED');
  assert.equal((await logout(token)).status, 401, 'a revoked token cannot log out again');

  const session = await AuthSession.findById(jwt.decode(token).sid).lean();
  assert.ok(session.revokedAt);
});

test('customer: a login on a second phone signs the first one out (SIGNED_IN_ELSEWHERE); the second keeps working', async () => {
  const phoneA = (await login(server.request, PHONE)).token;
  assert.equal(await activePointer(NORMALIZED), jwt.decode(phoneA).sid, 'first login is the active session');

  const phoneB = (await loginAgain()).token;
  assert.equal(await activePointer(NORMALIZED), jwt.decode(phoneB).sid);

  const refused = await me(phoneA);
  assert.equal(refused.status, 401);
  assert.equal(refused.body.error.code, 'SESSION_REVOKED');
  assert.deepEqual(refused.body.error.details, { reason: 'SIGNED_IN_ELSEWHERE' });
  assert.equal((await me(phoneB)).status, 200);
  assert.equal((await me(phoneB)).status, 200, 'and keeps working');
});

/** A coach account (role "coach" + Coach record) and an OTP login for it. */
const seedCoach = async (status = 'active') => {
  const coachUser = await User.create({
    phone: { raw: COACH_PHONE, normalized: COACH_NORMALIZED },
    profile: { name: 'Coach Prajwal' },
    roles: ['user', 'coach'],
    status,
  });
  await Coach.create({ userId: coachUser._id, profile: { level: 'LEVEL 1' }, status: 'active' });
  return coachUser;
};
const coachLogin = async () => {
  await skipOtpCooldown(COACH_NORMALIZED);
  return (await login(server.request, COACH_PHONE)).token;
};
const coachClients = (token) => server.request('GET', '/api/coach/clients', { token });

test('coach: a login on phone B leaves phone A signed in', async () => {
  await seedCoach();
  const phoneA = await coachLogin();
  const phoneB = await coachLogin();
  assert.notEqual(jwt.decode(phoneA).sid, jwt.decode(phoneB).sid, 'independent sessions');
  assert.equal((await coachClients(phoneA)).status, 200);
  assert.equal((await coachClients(phoneB)).status, 200);
  assert.equal((await me(phoneA)).status, 200);
  assert.equal(await activePointer(COACH_NORMALIZED), null, 'coaches never use the single-device pointer');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await AuthSession.countDocuments({ revokedAt: null, kind: 'app' }), 2, 'nothing marked replaced');
});

test('coach: phone B asking for a code right after phone A gets 429 OTP_RESEND_COOLDOWN (not a session error); A stays signed in, and B logs in once the minute is up', async () => {
  // The real report: logged in on phone A, then straight away on phone B.
  // The per-number resend cooldown answers B - the session code is never
  // reached, and A is untouched.
  await seedCoach();
  const phoneA = (await login(server.request, COACH_PHONE)).token;
  assert.equal((await coachClients(phoneA)).status, 200);

  const tooSoon = await server.request('POST', '/api/auth/request-otp', { body: { phone: COACH_PHONE } });
  assert.equal(tooSoon.status, 429);
  assert.equal(tooSoon.body.error.code, 'OTP_RESEND_COOLDOWN');
  assert.ok(tooSoon.body.error.details.retryAfterSeconds > 0);
  assert.equal(await AuthSession.countDocuments({ kind: 'app' }), 1, 'no session for B yet');
  assert.equal((await coachClients(phoneA)).status, 200);

  // A wrong code on B is refused and changes nothing.
  await skipOtpCooldown(COACH_NORMALIZED);
  const requested = await server.request('POST', '/api/auth/request-otp', { body: { phone: COACH_PHONE } });
  const right = requested.body.data.devOtp;
  const wrong = right.replace(/\d$/, (d) => String((Number(d) + 1) % 10));
  const refused = await server.request('POST', '/api/auth/verify-otp', { body: { phone: COACH_PHONE, otp: wrong } });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, 'OTP_INVALID');
  assert.equal(await AuthSession.countDocuments({ kind: 'app' }), 1);

  // The right code: B signs in alongside A.
  const verified = await server.request('POST', '/api/auth/verify-otp', {
    body: { phone: COACH_PHONE, otp: right },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  const phoneB = verified.body.data.token;
  assert.equal((await coachClients(phoneA)).status, 200);
  assert.equal((await coachClients(phoneB)).status, 200);
});

test('coach: phones A, B and C all stay signed in; logging out B ends only B', async () => {
  await seedCoach();
  const [a, b, c] = [await coachLogin(), await coachLogin(), await coachLogin()];
  for (const token of [a, b, c]) assert.equal((await coachClients(token)).status, 200);

  assert.equal((await logout(b)).status, 200);
  const refused = await coachClients(b);
  assert.equal(refused.status, 401);
  assert.equal(refused.body.error.code, 'SESSION_REVOKED');
  assert.deepEqual(refused.body.error.details, { reason: 'LOGGED_OUT' });
  assert.equal((await coachClients(a)).status, 200);
  assert.equal((await coachClients(c)).status, 200);
  assert.equal((await logout(b)).status, 401, 'a logged-out phone cannot log out again');
});

test('coach: blocking or deactivating the account cuts off every phone', async () => {
  await seedCoach();
  const phones = [await coachLogin(), await coachLogin(), await coachLogin()];
  for (const status of ['blocked', 'inactive']) {
    await User.updateOne({ 'phone.normalized': COACH_NORMALIZED }, { $set: { status } });
    for (const token of phones) {
      const res = await coachClients(token);
      assert.equal(res.status, 401, status);
      assert.equal(res.body.error.code, 'UNAUTHORIZED');
    }
  }
  // Nor can a new phone sign in: the OTP request itself is refused.
  await skipOtpCooldown(COACH_NORMALIZED);
  const requested = await server.request('POST', '/api/auth/request-otp', { body: { phone: COACH_PHONE } });
  assert.notEqual(requested.status, 200);
  assert.equal(requested.body.data?.devOtp, undefined);
});

test('coach: an older pre-session token keeps working after a new login, until logged out', async () => {
  const coachUser = await seedCoach();
  const old = jwt.sign({ sub: String(coachUser._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '30d' });
  await coachLogin();
  assert.equal((await coachClients(old)).status, 200, 'not retired by another phone');
  await logout(old);
  assert.equal((await coachClients(old)).status, 401);
});

test('customer and coach logging in at the same time do not affect each other', async () => {
  await seedCoach();
  // Seed both accounts' first sessions.
  const customerA = (await login(server.request, PHONE)).token;
  const coachA = await coachLogin();
  const customer = await User.findOne({ 'phone.normalized': NORMALIZED });
  const coach = await User.findOne({ 'phone.normalized': COACH_NORMALIZED });

  // Simultaneous second logins on both accounts.
  const [customerB, coachB, customerC, coachC] = await Promise.all([
    openSession(customer),
    openSession(coach),
    openSession(customer),
    openSession(coach),
  ]);

  // Customer: exactly one of A, B, C works - the pointer's.
  const customerStatuses = await Promise.all(
    [customerA, customerB.token, customerC.token].map((t) => me(t).then((r) => r.status)),
  );
  assert.equal(customerStatuses.filter((s) => s === 200).length, 1, String(customerStatuses));

  // Coach: all three work.
  for (const token of [coachA, coachB.token, coachC.token]) {
    assert.equal((await coachClients(token)).status, 200);
  }
  assert.equal(await activePointer(COACH_NORMALIZED), null);
});

test('a coach who becomes a customer again falls back to one phone at the next login', async () => {
  await seedCoach();
  const coachPhone = await coachLogin();
  await User.updateOne({ 'phone.normalized': COACH_NORMALIZED }, { $set: { roles: ['user'] } });
  // No active session named for this (now customer) account: refused, safely.
  assert.equal((await me(coachPhone)).status, 401);
  const fresh = await coachLogin();
  assert.equal((await me(fresh)).status, 200);
  assert.equal(await activePointer(COACH_NORMALIZED), jwt.decode(fresh).sid);
});

test('two logins at the same moment leave exactly one valid session', async () => {
  await login(server.request, PHONE);
  const user = await User.findOne({ 'phone.normalized': NORMALIZED });
  for (let round = 0; round < 5; round++) {
    const sessions = await Promise.all([openSession(user), openSession(user), openSession(user)]);
    const statuses = await Promise.all(sessions.map(({ token }) => me(token).then((r) => r.status)));
    assert.equal(statuses.filter((s) => s === 200).length, 1, `round ${round}: ${statuses}`);
    const winner = sessions[statuses.indexOf(200)];
    assert.equal(await activePointer(NORMALIZED), winner.sessionId, 'the pointer names the one that works');
  }
});

test('an old phone cannot sign out the newer one, and its logout is refused', async () => {
  const phoneA = (await login(server.request, PHONE)).token;
  const phoneB = (await loginAgain()).token;

  const stale = await logout(phoneA);
  assert.equal(stale.status, 401);
  assert.equal(await activePointer(NORMALIZED), jwt.decode(phoneB).sid, 'pointer untouched');
  assert.equal((await me(phoneB)).status, 200);

  // Even called straight on the service with the old session, the pointer stays.
  await revokeCurrentSession({
    payload: jwt.decode(phoneA),
    sessionId: jwt.decode(phoneA).sid,
    session: { kind: 'app' },
  });
  assert.equal(await activePointer(NORMALIZED), jwt.decode(phoneB).sid);
  assert.equal((await me(phoneB)).status, 200);
});

test('replaced sessions are marked for the record; logged-out ones say LOGGED_OUT', async () => {
  const phoneA = (await login(server.request, PHONE)).token;
  const phoneB = (await loginAgain()).token;
  await new Promise((resolve) => setTimeout(resolve, 50));
  const a = await AuthSession.findById(jwt.decode(phoneA).sid).lean();
  assert.equal(a.revokedReason, 'SIGNED_IN_ELSEWHERE');
  await logout(phoneB);
  const b = await AuthSession.findById(jwt.decode(phoneB).sid).lean();
  assert.equal(b.revokedReason, 'LOGGED_OUT');
  assert.deepEqual((await me(phoneB)).body.error.details, { reason: 'LOGGED_OUT' });
});

test('a blocked or deactivated account is refused even with a valid session', async () => {
  const { token } = await login(server.request, PHONE);
  for (const status of ['blocked', 'inactive']) {
    await User.updateOne({ 'phone.normalized': NORMALIZED }, { $set: { status } });
    const res = await me(token);
    assert.equal(res.status, 401, status);
    assert.equal(res.body.error.code, 'UNAUTHORIZED');
  }
  await User.updateOne({ 'phone.normalized': NORMALIZED }, { $set: { status: 'active' } });
  assert.equal((await me(token)).status, 200, 'reactivated: the session works again');
});

test('forged or foreign sessions get 401: unknown sid, another user\'s sid, no sid and no exp', async () => {
  const { token } = await login(server.request, PHONE);
  const { sub, sid } = jwt.decode(token);
  const other = await User.create({ phone: { raw: '918888888888', normalized: '918888888888' }, roles: ['user'] });
  const sign = (claims) => jwt.sign({ type: 'user', ...claims }, process.env.JWT_SECRET);

  for (const forged of [
    sign({ sub, sid: '64b000000000000000000000' }),
    sign({ sub: String(other._id), sid }),
    sign({ sub }),
  ]) {
    const res = await me(forged);
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'TOKEN_INVALID');
  }
});

test('a token from before sessions: works while the account has no active session, is revoked on logout, upgrades to the active session', async () => {
  const user = await User.create({ phone: { raw: NORMALIZED, normalized: NORMALIZED }, roles: ['user'], status: 'active' });
  const sub = String(user._id);
  const legacy = (n) => jwt.sign({ sub, type: 'user', n }, process.env.JWT_SECRET, { expiresIn: '30d' });

  // Still accepted, as before, while nothing newer is active.
  const old = legacy(1);
  assert.equal((await me(old)).status, 200);

  // Logout revokes it by hash.
  await logout(old);
  const res = await me(old);
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, 'SESSION_REVOKED');
  assert.equal(await RevokedToken.countDocuments(), 1);

  // An expired old token is refused, as it always was.
  const expired = jwt.sign({ sub, type: 'user' }, process.env.JWT_SECRET, { expiresIn: '-1h' });
  assert.equal((await me(expired)).body.error.code, 'TOKEN_INVALID');

  // Upgrade: becomes the account's active app session; the old token stops at once.
  const another = legacy(2);
  const third = legacy(3); // a second old phone
  const up = await server.request('POST', '/api/auth/session', { token: another });
  assert.equal(up.status, 200);
  const fresh = up.body.data.token;
  assert.equal(jwt.decode(fresh).exp, undefined);
  assert.equal(await activePointer(NORMALIZED), jwt.decode(fresh).sid, 'the exchange sets the pointer');
  assert.equal((await me(fresh)).status, 200);
  assert.equal((await me(another)).status, 401);

  // Another old phone cannot come back - nor swap its token - once a session is active.
  const lateOld = await me(third);
  assert.equal(lateOld.status, 401);
  assert.deepEqual(lateOld.body.error.details, { reason: 'SIGNED_IN_ELSEWHERE' });
  assert.equal((await server.request('POST', '/api/auth/session', { token: third })).status, 401);

  // A session token has nothing to upgrade.
  const again = await server.request('POST', '/api/auth/session', { token: fresh });
  assert.equal(again.body.data.token, null);
});

test('an OTP login makes old pre-session tokens stop working', async () => {
  const user = await User.create({ phone: { raw: NORMALIZED, normalized: NORMALIZED }, roles: ['user'], status: 'active' });
  const old = jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '30d' });
  assert.equal((await me(old)).status, 200);
  await login(server.request, PHONE);
  assert.equal((await me(old)).status, 401);
});

test('an old pre-session token stays refused after the newer phone logs out (pointer back to null)', async () => {
  const user = await User.create({ phone: { raw: NORMALIZED, normalized: NORMALIZED }, roles: ['user'], status: 'active' });
  const old = jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '30d' });
  assert.equal((await me(old)).status, 200);

  const { token } = await login(server.request, PHONE);
  await logout(token);
  assert.equal(await activePointer(NORMALIZED), null, 'logout cleared the pointer');

  const res = await me(old);
  assert.equal(res.status, 401, 'the old phone does not come back');
  assert.deepEqual(res.body.error.details, { reason: 'SIGNED_IN_ELSEWHERE' });
  assert.equal((await server.request('POST', '/api/auth/session', { token: old })).status, 401, 'nor swap its token');
});

test('Admin Portal: several browsers at once, each with an expiry, revoked one by one - and an app login does not touch them', async () => {
  await User.create({
    phone: { raw: '918123260930', normalized: '918123260930' },
    profile: { name: 'Prajwal', email: 'prajwal@gogetfitonline.com' },
    roles: ['user'],
    status: 'active',
  });
  await provisionAdmin({ phone: '918123260930', password: 'bootstrap-pass-123', apply: true });
  const adminLogin = async () =>
    (
      await server.request('POST', '/api/auth/admin/login', {
        body: { email: 'prajwal@gogetfitonline.com', password: 'bootstrap-pass-123' },
      })
    ).body.data.token;
  const adminMe = (token) => server.request('GET', '/api/admin/me', { token });

  const laptop = await adminLogin();
  const desktop = await adminLogin();
  const claims = jwt.decode(laptop);
  assert.equal(claims.exp - claims.iat, 30 * DAY_S, 'admin tokens keep the 30-day default');
  assert.equal((await AuthSession.findById(claims.sid).lean()).kind, 'admin');
  assert.equal((await adminMe(laptop)).status, 200);
  assert.equal((await adminMe(desktop)).status, 200, 'both browsers stay signed in');

  // The same person signing in on the app does not sign the portal out.
  const appToken = (await login(server.request, '8123260930')).token;
  assert.equal((await me(appToken)).status, 200);
  assert.equal((await adminMe(laptop)).status, 200);
  assert.equal((await adminMe(desktop)).status, 200);

  // Logging out one browser leaves the other.
  await logout(laptop);
  assert.equal((await adminMe(laptop)).status, 401);
  assert.equal((await adminMe(desktop)).status, 200);
  assert.equal((await me(appToken)).status, 200, 'and the app session');
});

test('a pending callback request still locks the customer after switching phones, and after logout and login', async () => {
  const { token } = await login(server.request, PHONE);
  const user = await User.findOneAndUpdate(
    { 'phone.normalized': NORMALIZED },
    { $set: { 'profile.name': 'Rohit Sharma' } },
    { new: true },
  );
  const coachUser = await User.create({
    phone: { raw: '917000000001', normalized: '917000000001' },
    profile: { name: 'Coach Prajwal' },
    roles: ['user', 'coach'],
    status: 'active',
  });
  const coach = await Coach.create({ userId: coachUser._id, profile: { level: 'LEVEL 1' }, status: 'active' });
  const plan = await GogetfitPlan.create({
    name: '24 Weeks GOGETFIT Plan',
    planType: 'Enrollment',
    coachLevel: 'LEVEL 1',
    durationWeeks: 24,
    personsAllowed: 1,
    pricing: { basePrice: 8999, reward: null },
    image: { url: 'http://10.0.2.2:3000/media/plan.jpg', storageKey: 'plan.jpg' },
    status: 'active',
  });
  await CartItem.create({ userId: user._id, coachId: coach._id, planId: plan._id, status: 'active' });

  const created = await server.request('POST', '/api/call-requests', {
    token,
    body: { preferredTime: 'FIRST_HALF', idempotencyKey: 'before-logout' },
  });
  assert.equal(created.status, 201);

  // Another phone signs in (no logout): the first is refused, the lock stays.
  const { token: next } = await loginAgain();
  assert.equal((await me(token)).status, 401);

  const eligibility = await server.request('GET', '/api/call-requests/eligibility', { token: next });
  assert.equal(eligibility.status, 200);
  assert.equal(eligibility.body.data.canRequestCallback, false);
  assert.equal(eligibility.body.data.activeRequest.id, created.body.data.callRequest.id);

  const blocked = await server.request('POST', '/api/call-requests', {
    token: next,
    body: { preferredTime: 'EVENING', idempotencyKey: 'after-login' },
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'CALL_REQUEST_PENDING');
  assert.equal(await CallRequest.countDocuments(), 1);

  await logout(next);
  const { token: third } = await loginAgain();
  const still = await server.request('GET', '/api/call-requests/eligibility', { token: third });
  assert.equal(still.body.data.canRequestCallback, false, 'logout does not release it either');
  assert.equal(await CallRequest.countDocuments(), 1);
});
