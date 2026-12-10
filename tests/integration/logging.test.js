// First, as in app.js/server.js: the Mongoose logging plugin before any model compiles.
import '../../src/logging/register.js';

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import jwt from 'jsonwebtoken';

import User from '../../src/models/user.model.js';
import Coach from '../../src/models/coach.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import { errorHandler } from '../../src/middleware/error.middleware.js';
import { requireAuth } from '../../src/middleware/auth.middleware.js';
import { fetchYouTubeOEmbed, setOEmbedFetch } from '../../src/utils/youtube.js';
import {
  REDACTED,
  closeLogging,
  configureLogging,
  instrumentRouter,
  requestContext,
  requestLogger,
} from '../../src/logging/index.js';
import { clearTestDb, connectTestDb, disconnectTestDb, skipOtpCooldown, startTestServer } from '../helpers/test-server.js';

const LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ggf-api-logs-'));
const OPTS = { toFile: true, dir: LOG_DIR, console: false, level: 'debug', slowApiMs: 150, verySlowApiMs: 400 };

let server;
let mini;
let member;
let memberToken;
let other;
let otherToken;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const seedUser = (phone, name, roles = ['user']) =>
  User.create({ phone: { raw: phone, normalized: phone }, profile: { name }, roles, status: 'active' });

/** Flushes the file, reads every entry, and reopens the log (appending). */
const entries = async () => {
  await closeLogging();
  const lines = fs
    .readdirSync(LOG_DIR)
    .filter((f) => /^gogetfit-.*\.log(\.\d+)?$/.test(f))
    .flatMap((f) => fs.readFileSync(path.join(LOG_DIR, f), 'utf8').split('\n'))
    .filter(Boolean);
  await configureLogging(OPTS);
  return lines.map((l) => JSON.parse(l));
};
const ofRequest = async (res) => {
  const id = res.headers['x-request-id'];
  assert.ok(id, 'X-Request-Id header');
  return (await entries()).filter((e) => e.requestId === id);
};
const one = (list, type) => {
  const found = list.filter((e) => e.type === type);
  assert.equal(found.length, 1, `exactly one ${type}, got ${found.length}: ${list.map((e) => e.type).join(', ')}`);
  return found[0];
};

/** A small app with the same logging stack, for failures the real routes cannot be made to produce. */
const startMiniApp = async () => {
  const app = express();
  app.use(requestContext);
  app.use(express.json());
  app.use(requestLogger);
  const router = express.Router();
  router.get('/boom', function boomController() {
    throw new TypeError("Cannot read properties of undefined (reading 'plan')");
  });
  router.get('/async-boom', async function asyncBoomController() {
    await new Promise((r) => setTimeout(r, 5));
    throw new Error('Renewal service exploded');
  });
  router.get('/slow', async function slowController(req, res) {
    await new Promise((r) => setTimeout(r, Number(req.query.ms ?? 200)));
    res.json({ success: true });
  });
  router.get('/db-timeout', async function dbTimeoutController() {
    const error = new Error('Server selection timed out after 30000 ms');
    error.name = 'MongoServerSelectionError';
    throw error;
  });
  router.post('/duplicate', requireAuth, async function duplicateController(req, res) {
    // A real duplicate key from MongoDB: the member's own phone again.
    await User.create({ phone: { raw: req.user.phone.normalized, normalized: req.user.phone.normalized }, status: 'active' });
    res.json({ success: true });
  });
  router.get('/external', async function externalController(req, res) {
    const result = await fetchYouTubeOEmbed('dQw4w9WgXcQ');
    res.json({ success: true, data: { status: result.status } });
  });
  router.put('/upload', express.raw({ type: 'image/png', limit: '1mb' }), function uploadController(req, res) {
    res.json({ success: true, data: { bytes: req.body.length } });
  });
  router.get('/file', function fileController(req, res) {
    res.type('application/octet-stream').send(Buffer.alloc(4096, 7));
  });
  app.use('/api', instrumentRouter(router));
  app.use(errorHandler);
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return {
    fetch: (p, init) => fetch(`${base}${p}`, init),
    close: () => new Promise((r) => srv.close(r)),
  };
};

const headersOf = (res) => Object.fromEntries(res.headers);

before(async () => {
  await configureLogging(OPTS);
  await connectTestDb();
  server = await startTestServer();
  mini = await startMiniApp();
});

after(async () => {
  setOEmbedFetch(null);
  await server?.close();
  await mini?.close();
  await disconnectTestDb();
  await closeLogging();
  fs.rmSync(LOG_DIR, { recursive: true, force: true });
});

beforeEach(async () => {
  await clearTestDb();
  member = await seedUser('919876543210', 'Rahul Sharma');
  other = await seedUser('919123456789', 'Priya Nair');
  memberToken = tokenFor(member);
  otherToken = tokenFor(other);
});

// --- API request / response ---------------------------------------------------

test('authenticated GET: request, auth, controller and one response, all with the verified member', async () => {
  const res = await server.request('GET', '/api/users/me', { token: memberToken });
  assert.equal(res.status, 200);
  const list = await ofRequest(res);
  const req = one(list, 'API_REQUEST');
  assert.equal(req.request.method, 'GET');
  assert.equal(req.request.endpoint, '/api/users/me');
  assert.equal(req.authenticated, true);
  assert.deepEqual(req.user, { id: String(member._id), name: 'Rahul Sharma', phone: '919876543210', roles: ['user'] });
  one(list, 'AUTH_SUCCESS');
  assert.equal(one(list, 'CONTROLLER_STARTED').handler, 'getMe');
  assert.equal(one(list, 'CONTROLLER_COMPLETED').statusCode, 200);
  const resp = one(list, 'API_RESPONSE');
  assert.equal(resp.response.statusCode, 200);
  assert.equal(resp.response.outcome, 'success');
  assert.ok(resp.response.durationMs >= 0);
  assert.ok(resp.response.bytes > 0);
  assert.equal(resp.request.route, '/api/users/me');
  assert.equal(resp.user.phone, '919876543210');
  // /users/me carries the fitness profile: the body is logged as shape only.
  assert.equal(resp.response.body.success, true);
  assert.equal(resp.response.body.data._shapeOnly, true);
  // The order of the lifecycle in the file.
  const order = list.map((e) => e.type);
  assert.ok(order.indexOf('API_REQUEST') < order.indexOf('CONTROLLER_STARTED'));
  assert.ok(order.indexOf('CONTROLLER_COMPLETED') < order.indexOf('API_RESPONSE'));
});

test('GET with query parameters logs the query', async () => {
  const res = await server.request('GET', '/api/coaches?page=2&pageSize=5&search=pra', { token: memberToken });
  const list = await ofRequest(res);
  assert.deepEqual(one(list, 'API_REQUEST').request.query, { page: '2', pageSize: '5', search: 'pra' });
  one(list, 'API_RESPONSE');
});

test('successful POST: payload and the actual response body are captured; the response is unchanged', async () => {
  const res = await server.request('POST', '/api/auth/request-otp', { body: { phone: '9876501234' } });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  const list = await ofRequest(res);
  const req = one(list, 'API_REQUEST');
  assert.deepEqual(req.request.payload, { phone: '9876501234' });
  assert.equal(req.authenticated, false);
  assert.equal(req.user, undefined);
  const resp = one(list, 'API_RESPONSE');
  assert.equal(resp.response.body.message, 'OTP sent');
  assert.equal(resp.response.body.data.phone, res.body.data.phone);
  // devOtp (OTP_DEBUG) reaches the app but never the log.
  if (res.body.data.devOtp) assert.equal(resp.response.body.data.devOtp, REDACTED);
  assert.ok(list.some((e) => e.type === 'OTP_REQUEST_STARTED'));
  assert.ok(list.some((e) => e.type === 'OTP_REQUEST_COMPLETED'));
  const delivery = list.find((e) => e.type === 'EXTERNAL_CALL_COMPLETED');
  assert.equal(delivery.outcome.status, 'accepted');
});

test('login: the OTP and token are masked; the member is identified from the server, not the body', async () => {
  const phone = '9876511111';
  const requested = await server.request('POST', '/api/auth/request-otp', { body: { phone } });
  await skipOtpCooldown(requested.body.data.phone);
  const otp = requested.body.data.devOtp;
  assert.ok(otp, 'tests run with OTP_DEBUG');
  const res = await server.request('POST', '/api/auth/verify-otp', { body: { phone, otp } });
  assert.ok([200, 201].includes(res.status));
  assert.ok(res.body.data.token, 'the app still gets its token');
  const list = await ofRequest(res);
  assert.equal(one(list, 'API_REQUEST').request.payload.otp, REDACTED);
  const completed = one(list, 'LOGIN_COMPLETED');
  assert.equal(completed.user.phone, res.body.data.user.phone);
  const resp = one(list, 'API_RESPONSE');
  assert.equal(resp.user.id, res.body.data.user.id);
  assert.equal(resp.response.body.data._shapeOnly, true);
  const text = JSON.stringify(list);
  assert.equal(text.includes(res.body.data.token), false, 'token never written');
  assert.equal(text.includes(`"${otp}"`), false, 'otp never written');
});

test('a failed login (wrong OTP) is logged as LOGIN_FAILED with the reason', async () => {
  const phone = '9876522222';
  await server.request('POST', '/api/auth/request-otp', { body: { phone } });
  const requested = await server.request('POST', '/api/auth/verify-otp', { body: { phone, otp: '0000' } });
  // (one in 10 000 chance '0000' is the real code: then it is simply a login)
  const res = requested.status < 400 ? await server.request('POST', '/api/auth/verify-otp', { body: { phone, otp: '0000' } }) : requested;
  assert.equal(res.status >= 400, true);
  const list = await ofRequest(res);
  const failed = one(list, 'LOGIN_FAILED');
  assert.equal(failed.level, 'WARN');
  assert.ok(failed.error.code);
  one(list, 'API_CLIENT_ERROR');
  assert.equal(one(list, 'API_RESPONSE').response.outcome, 'client_error');
});

test('empty payload and unauthenticated requests are logged without guessing an identity', async () => {
  const res = await server.request('POST', '/api/auth/request-otp', { body: {} });
  assert.equal(res.status, 400);
  const list = await ofRequest(res);
  const req = one(list, 'API_REQUEST');
  assert.deepEqual(req.request.payload, {});
  assert.equal(req.user, undefined);
  const err = one(list, 'API_CLIENT_ERROR');
  assert.equal(err.api.statusCode, 400);
  assert.equal(err.api.errorCode, 'VALIDATION_ERROR');
  one(list, 'API_RESPONSE');
});

test('missing / invalid token: AUTH_FAILED, no identity, 401 response logged once', async () => {
  const noToken = await server.request('GET', '/api/users/me');
  assert.equal(noToken.status, 401);
  let list = await ofRequest(noToken);
  one(list, 'AUTH_FAILED');
  assert.equal(one(list, 'API_RESPONSE').response.statusCode, 401);

  const bad = await server.request('GET', '/api/users/me', { token: 'not-a-jwt' });
  assert.equal(bad.status, 401);
  list = await ofRequest(bad);
  const failed = one(list, 'AUTH_FAILED');
  assert.ok(failed.errorCode);
  assert.equal(one(list, 'API_REQUEST').user, undefined);
  assert.equal(JSON.stringify(list).includes('not-a-jwt'), false, 'token never written');
});

test('forbidden access (member on an admin route) is AUTH_FORBIDDEN', async () => {
  const res = await server.request('GET', '/api/admin/users', { token: memberToken });
  assert.equal(res.status, 403);
  const list = await ofRequest(res);
  one(list, 'AUTH_FORBIDDEN');
  assert.equal(one(list, 'API_RESPONSE').user.id, String(member._id));
});

test('client-supplied identity in the body never replaces the authenticated member', async () => {
  const res = await server.request('PATCH', '/api/users/me/profile', {
    token: memberToken,
    body: { userId: String(other._id), name: 'Rahul Sharma', phone: '919123456789', user: { id: String(other._id) } },
  });
  const list = await ofRequest(res);
  for (const e of list) {
    if (e.user) assert.equal(e.user.id, String(member._id), `${e.type} names the token's member`);
  }
  assert.equal(one(list, 'API_RESPONSE').user.phone, '919876543210');
});

test('concurrent requests from different members never mix identities', async () => {
  const calls = Array.from({ length: 16 }, (_, i) => server.request('GET', '/api/users/me', { token: i % 2 ? otherToken : memberToken }));
  const results = await Promise.all(calls);
  const all = await entries();
  results.forEach((res, i) => {
    const expected = i % 2 ? String(other._id) : String(member._id);
    const mine = all.filter((e) => e.requestId === res.headers['x-request-id']);
    assert.equal(mine.filter((e) => e.type === 'API_RESPONSE').length, 1);
    for (const e of mine) if (e.user) assert.equal(e.user.id, expected);
  });
});

test('a large payload is truncated and marked; the request still succeeds as before', async () => {
  const body = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`field${i}`, 'x'.repeat(1500)]));
  body.phone = '9876533333';
  const res = await server.request('POST', '/api/auth/request-otp', { body });
  assert.equal(res.status, 200);
  const list = await ofRequest(res);
  const payload = one(list, 'API_REQUEST').request.payload;
  assert.equal(payload._truncated, true);
  assert.ok(payload.originalBytes > 16 * 1024);
});

test('a malformed JSON body: 400, logged with the parse error and one response', async () => {
  const res = await fetch(`${server.baseUrl}/api/auth/request-otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"phone": 98765' });
  assert.equal(res.status, 400);
  const list = await ofRequest({ headers: headersOf(res) });
  const err = one(list, 'API_CLIENT_ERROR');
  assert.equal(err.api.errorCode, 'VALIDATION_ERROR');
  assert.equal(err.error.type, 'entity.parse.failed');
  one(list, 'API_REQUEST');
  one(list, 'API_RESPONSE');
});

test('health endpoints: payload and response logged as shape only (no values)', async () => {
  const res = await server.request('PUT', '/api/users/me/daily-updates/2026-12-09', { token: memberToken, body: { weight: 81.7, steps: 12345, waterLitres: 3 } });
  const list = await ofRequest(res);
  const payload = one(list, 'API_REQUEST').request.payload;
  assert.equal(payload._shapeOnly, true);
  assert.deepEqual(payload.shape, { weight: 'number', steps: 'number', waterLitres: 'number' });
  assert.equal(JSON.stringify(list).includes('81.7'), false);
});

// --- errors -------------------------------------------------------------------

test('unexpected synchronous exception: API_ERROR with the original error and full stack', async () => {
  const res = await mini.fetch('/api/boom');
  assert.equal(res.status, 500);
  const list = await ofRequest({ headers: headersOf(res) });
  const err = one(list, 'API_ERROR');
  assert.equal(err.level, 'ERROR');
  assert.equal(err.error.name, 'TypeError');
  assert.match(err.error.message, /reading 'plan'/);
  assert.match(err.error.stack, /boomController/);
  assert.equal(err.api.controller, 'boomController');
  assert.equal(one(list, 'CONTROLLER_FAILED').level, 'ERROR');
  assert.equal(one(list, 'API_RESPONSE').response.outcome, 'server_error');
});

test('asynchronously rejected error is captured the same way', async () => {
  const res = await mini.fetch('/api/async-boom');
  assert.equal(res.status, 500);
  const list = await ofRequest({ headers: headersOf(res) });
  const err = one(list, 'API_ERROR');
  assert.equal(err.error.message, 'Renewal service exploded');
  assert.match(err.error.stack, /asyncBoomController/);
});

test('database exception (real duplicate key): DB_ERROR with model and code, then API error context', async () => {
  const res = await mini.fetch('/api/duplicate', { method: 'POST', headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 409);
  const list = await ofRequest({ headers: headersOf(res) });
  const dbError = one(list, 'DB_ERROR');
  assert.equal(dbError.db.model, 'User');
  assert.equal(dbError.db.operation, 'insert');
  assert.equal(dbError.db.code, 11000);
  assert.equal(dbError.db.kind, 'duplicate_key');
  assert.equal(dbError.user.id, String(member._id));
  const apiErr = one(list, 'API_CLIENT_ERROR');
  assert.equal(apiErr.db.kind, 'duplicate_key');
});

test('database timeout is classified as a timeout', async () => {
  const res = await mini.fetch('/api/db-timeout');
  assert.equal(res.status, 500);
  const list = await ofRequest({ headers: headersOf(res) });
  assert.equal(one(list, 'API_ERROR').db.kind, 'timeout');
});

test('slow APIs: WARN past the threshold, extra context past the second', async () => {
  let res = await mini.fetch('/api/slow?ms=200');
  let list = await ofRequest({ headers: headersOf(res) });
  const slow = one(list, 'API_SLOW');
  assert.equal(slow.level, 'WARN');
  assert.equal(slow.thresholdMs, 150);
  res = await mini.fetch('/api/slow?ms=450');
  list = await ofRequest({ headers: headersOf(res) });
  const verySlow = one(list, 'API_VERY_SLOW');
  assert.ok(verySlow.process.heapUsedMb > 0);
  assert.ok(verySlow.response.durationMs >= 400);
});

test('external API failure is logged with its outcome', async () => {
  setOEmbedFetch(async () => {
    throw new Error('getaddrinfo ENOTFOUND www.youtube.com');
  });
  const res = await mini.fetch('/api/external');
  assert.equal(res.status, 200);
  const list = await ofRequest({ headers: headersOf(res) });
  one(list, 'EXTERNAL_CALL_STARTED');
  const done = one(list, 'EXTERNAL_CALL_COMPLETED');
  assert.equal(done.level, 'WARN');
  assert.equal(done.outcome.status, 'failed');
  assert.match(done.outcome.error, /ENOTFOUND/);
  setOEmbedFetch(null);
});

test('binary uploads and file responses are logged by size only', async () => {
  let res = await mini.fetch('/api/upload', { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: Buffer.alloc(3000, 1) });
  assert.equal(res.status, 200);
  let list = await ofRequest({ headers: headersOf(res) });
  const payload = one(list, 'API_REQUEST').request.payload;
  assert.equal(payload._binary, true);
  assert.equal(payload.bytes, 3000);
  res = await mini.fetch('/api/file');
  assert.equal((await res.arrayBuffer()).byteLength, 4096);
  list = await ofRequest({ headers: headersOf(res) });
  assert.deepEqual(one(list, 'API_RESPONSE').response.body, { _binary: true, contentType: 'application/octet-stream', bytes: 4096 });
});

test('business flow: plan purchase milestones, DB writes and response share one request id', async () => {
  const coachUser = await seedUser('917000000001', 'Coach Prajwal', ['user', 'coach']);
  const coach = await Coach.create({ userId: coachUser._id, profile: { level: 'LEVEL 1' }, status: 'active' });
  const plan = await GogetfitPlan.create({ name: '12 WEEKS GOGETFIT PLAN', planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: 12, personsAllowed: 1, pricing: { basePrice: 4999, reward: null }, status: 'active' });
  const added = await server.request('POST', '/api/users/me/cart', { token: memberToken, body: { coachId: String(coach._id), planId: String(plan._id) } });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const cartItemId = added.body.data.item.id;
  const res = await server.request('POST', `/api/users/me/cart/${cartItemId}/purchase`, { token: memberToken, body: { paymentReference: 'pay_log_0001', paymentMethod: 'upi' } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const list = await ofRequest(res);
  const types = list.map((e) => e.type);
  for (const t of ['API_REQUEST', 'AUTH_SUCCESS', 'CONTROLLER_STARTED', 'PLAN_PURCHASE_STARTED', 'DB_WRITE', 'PLAN_PURCHASE_COMPLETED', 'CONTROLLER_COMPLETED', 'API_RESPONSE']) {
    assert.ok(types.includes(t), `${t} in ${types.join(', ')}`);
  }
  const done = one(list, 'PLAN_PURCHASE_COMPLETED');
  assert.equal(done.ids.paymentReference, 'pay_log_0001');
  assert.ok(done.outcome.enrolledClientId);
  assert.equal(done.user.phone, '919876543210');
  assert.ok(types.indexOf('PLAN_PURCHASE_STARTED') < types.indexOf('PLAN_PURCHASE_COMPLETED'));
  const write = list.find((e) => e.type === 'DB_WRITE' && e.db.model === 'EnrolledClient');
  assert.ok(write, 'the enrollment insert is logged');
  assert.equal(one(list, 'API_RESPONSE').db.writes > 0, true);
});

// --- reliability ----------------------------------------------------------------

test('logging that cannot write never breaks an API', async () => {
  const blocker = path.join(LOG_DIR, 'blocker-file');
  fs.writeFileSync(blocker, 'x');
  const stderr = process.stderr.write;
  process.stderr.write = () => true;
  try {
    await configureLogging({ ...OPTS, dir: path.join(blocker, 'Logs') });
    const res = await server.request('GET', '/api/users/me', { token: memberToken });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.id ?? res.body.data.user?.id ?? String(member._id), String(member._id));
  } finally {
    process.stderr.write = stderr;
    fs.rmSync(blocker, { force: true });
    await configureLogging(OPTS);
  }
});

test('an unhandled rejection is logged as FATAL with its stack, flushed, and the process exits 1', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ggf-fatal-'));
  const script = `
    import { configureLogging, installProcessHandlers } from ${JSON.stringify(path.resolve('src/logging/index.js'))};
    await configureLogging({ toFile: true, dir: ${JSON.stringify(dir)}, console: false });
    installProcessHandlers();
    setTimeout(() => { Promise.reject(new Error('background renewal crashed')); }, 10);
    setTimeout(() => {}, 10000);
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, NODE_TEST_CONTEXT: '' }, timeout: 15000 });
  assert.equal(run.status, 1, run.stderr?.toString());
  const lines = fs.readdirSync(dir).filter((f) => f.startsWith('gogetfit-')).flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n')).filter(Boolean).map((l) => JSON.parse(l));
  const fatal = lines.find((e) => e.type === 'UNHANDLED_REJECTION');
  assert.equal(fatal.level, 'FATAL');
  assert.match(fatal.error.stack, /background renewal crashed/);
  assert.ok(lines.find((e) => e.type === 'APP_EXIT_AFTER_FATAL'));
  fs.rmSync(dir, { recursive: true, force: true });
});
