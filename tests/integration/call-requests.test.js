import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import User from '../../src/models/user.model.js';
import Coach from '../../src/models/coach.model.js';
import CartItem from '../../src/models/cart-item.model.js';
import CallRequest from '../../src/models/call-request.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

let server;
let admin;
let adminToken;
let member;
let memberToken;
let coach;
let plan;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });

const seedUser = (phone, name, roles = ['user']) =>
  User.create({
    phone: { raw: phone, normalized: phone, e164: `+${phone}` },
    profile: { name },
    roles,
    status: 'active',
  });

const seedCart = (userId = member._id) =>
  CartItem.create({ userId, coachId: coach._id, planId: plan._id, status: 'active' });

const post = (body, token = memberToken) => server.request('POST', '/api/call-requests', { token, body });
const adminGet = (path, token = adminToken) => server.request('GET', `/api/admin/call-requests${path}`, { token });
const complete = (id, body, token = adminToken) =>
  server.request('PATCH', `/api/admin/call-requests/${id}/complete`, { token, body });
const reopen = (id, token = adminToken) => server.request('PATCH', `/api/admin/call-requests/${id}/reopen`, { token });

const eligibility = (token = memberToken) => server.request('GET', '/api/call-requests/eligibility', { token });
const PENDING_MESSAGE = 'Your callback request has been received. Our team will contact you in 2-3 working days.';

/** Each seeded row gets its own customer unless told otherwise: one pending per customer. */
const seedRequest = (overrides = {}) =>
  CallRequest.create({
    userId: new mongoose.Types.ObjectId(),
    customerName: 'Rohit Sharma',
    phoneNumber: '+919876543210',
    products: [{ productId: plan._id, productName: plan.name, quantity: 1 }],
    preferredTime: 'FIRST_HALF',
    ...overrides,
  });

before(async () => {
  await connectTestDb();
  await CallRequest.syncIndexes();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  await CallRequest.deleteMany({});
  admin = await seedUser('918000000000', 'Admin Asha', ['user', 'admin']);
  adminToken = tokenFor(admin);
  member = await seedUser('919876543210', 'Rohit Sharma');
  memberToken = tokenFor(member);
  const coachUser = await seedUser('917000000001', 'Coach Prajwal', ['user', 'coach']);
  coach = await Coach.create({ userId: coachUser._id, profile: { level: 'LEVEL 1' }, status: 'active' });
  plan = await GogetfitPlan.create({
    name: '24 Weeks GOGETFIT Plan',
    planType: 'Enrollment',
    coachLevel: 'LEVEL 1',
    durationWeeks: 24,
    personsAllowed: 1,
    pricing: { basePrice: 8999, reward: null },
    image: { url: 'http://10.0.2.2:3000/media/plan.jpg', storageKey: 'plan.jpg' },
    status: 'active',
  });
});

after(async () => {
  await CallRequest.deleteMany({});
  await server.close();
  await disconnectTestDb();
});

// ─── member ──────────────────────────────────────────────────────────────────

test('every endpoint requires authentication', async () => {
  const id = '000000000000000000000000';
  for (const [method, path] of [
    ['POST', '/api/call-requests'],
    ['GET', '/api/call-requests/eligibility'],
    ['GET', '/api/admin/call-requests'],
    ['GET', `/api/admin/call-requests/${id}`],
    ['PATCH', `/api/admin/call-requests/${id}/complete`],
    ['PATCH', `/api/admin/call-requests/${id}/reopen`],
  ]) {
    const res = await server.request(method, path, {});
    assert.equal(res.status, 401, `${method} ${path}`);
  }
});

test('a customer gets 403 on every admin endpoint', async () => {
  const doc = await seedRequest();
  for (const [method, path, body] of [
    ['GET', '/api/admin/call-requests'],
    ['GET', `/api/admin/call-requests/${doc._id}`],
    ['PATCH', `/api/admin/call-requests/${doc._id}/complete`, { comments: 'x' }],
    ['PATCH', `/api/admin/call-requests/${doc._id}/reopen`],
  ]) {
    const res = await server.request(method, path, { token: memberToken, body });
    assert.equal(res.status, 403, `${method} ${path}`);
  }
  assert.equal((await CallRequest.findById(doc._id).lean()).callStatus, 'NOT_DONE');
});

test('an empty cart is rejected with CART_EMPTY', async () => {
  // A removed item is not a cart.
  await CartItem.create({ userId: member._id, coachId: coach._id, planId: plan._id, status: 'removed' });
  const res = await post({ preferredTime: 'FIRST_HALF' });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'CART_EMPTY');
  assert.equal(await CallRequest.countDocuments(), 0);
});

test('an invalid or missing preferredTime is rejected', async () => {
  await seedCart();
  for (const body of [{ preferredTime: 'NIGHT' }, {}, { preferredTime: 'first_half' }]) {
    const res = await post(body);
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
  }
  assert.equal(await CallRequest.countDocuments(), 0);
});

test('creates from the profile and cart, ignoring identity and products in the body', async () => {
  const item = await seedCart();
  const res = await post({
    preferredTime: 'EVENING',
    customerName: 'Hacker',
    phoneNumber: '+10000000000',
    userId: String(admin._id),
    products: [{ productName: 'Free plan', price: 0 }],
  });
  assert.equal(res.status, 201);
  const cr = res.body.data.callRequest;
  assert.equal(cr.userId, String(member._id));
  assert.equal(cr.customerName, 'Rohit Sharma');
  assert.equal(cr.phoneNumber, '+919876543210');
  assert.equal(cr.preferredTime, 'EVENING');
  assert.deepEqual(cr.products, [
    {
      productId: String(plan._id),
      cartItemId: String(item._id),
      productName: '24 Weeks GOGETFIT Plan',
      coachName: 'Coach Prajwal',
      image: 'http://10.0.2.2:3000/media/plan.jpg',
      duration: '24 Weeks',
      price: 8999,
      quantity: 1,
    },
  ]);
  // Defaults.
  assert.equal(cr.callStatus, 'NOT_DONE');
  assert.equal(cr.comments, null);
  assert.equal(cr.completedAt, null);
  assert.equal(cr.completedBy, null);
  assert.deepEqual(cr.history, []);
  assert.ok(!Number.isNaN(Date.parse(cr.requestedAt)));
  assert.ok(!Number.isNaN(Date.parse(cr.updatedAt)));

  // No order, no payment, no cart change.
  assert.equal((await CartItem.findById(item._id).lean()).status, 'active');
});

test('a phone without e164 falls back to + normalized', async () => {
  await User.updateOne({ _id: member._id }, { $unset: { 'phone.e164': 1 } });
  await seedCart();
  const res = await post({ preferredTime: 'FIRST_HALF' });
  assert.equal(res.body.data.callRequest.phoneNumber, '+919876543210');
});

test('the product snapshot survives the cart item being removed and the plan repriced', async () => {
  const item = await seedCart();
  const created = await post({ preferredTime: 'SECOND_HALF' });
  await server.request('DELETE', `/api/users/me/cart/${item._id}`, { token: memberToken });
  await GogetfitPlan.updateOne({ _id: plan._id }, { $set: { 'pricing.basePrice': 1 } });

  const res = await adminGet(`/${created.body.data.callRequest.id}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.callRequest.products[0].price, 8999);
  assert.equal(res.body.data.callRequest.products[0].productName, '24 Weeks GOGETFIT Plan');
});

test('the same idempotencyKey returns the original with 200', async () => {
  await seedCart();
  const key = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
  const first = await post({ preferredTime: 'FIRST_HALF', idempotencyKey: key });
  assert.equal(first.status, 201);

  const again = await post({ preferredTime: 'EVENING', idempotencyKey: key });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.callRequest.id, first.body.data.callRequest.id);
  assert.equal(again.body.data.callRequest.preferredTime, 'FIRST_HALF');

  // Still a retry after the call is done: the key never makes a second row.
  await complete(first.body.data.callRequest.id, { comments: 'Called' });
  const late = await post({ preferredTime: 'EVENING', idempotencyKey: key });
  assert.equal(late.status, 200);
  assert.equal(late.body.data.callRequest.id, first.body.data.callRequest.id);
  assert.equal(await CallRequest.countDocuments(), 1);
});

// ─── the callback lock ───────────────────────────────────────────────────────

test('eligibility: true with no requests and with only DONE history', async () => {
  const none = await eligibility();
  assert.equal(none.status, 200);
  assert.deepEqual(none.body.data, { canRequestCallback: true, activeRequest: null, message: 'You can request a callback.' });

  await seedRequest({ userId: member._id, callStatus: 'DONE', comments: 'Done' });
  await seedRequest({ userId: member._id, callStatus: 'DONE', comments: 'Done again' });
  assert.equal((await eligibility()).body.data.canRequestCallback, true);
});

test('a pending request locks: eligibility false, second POST 409 with activeRequest, same key 200', async () => {
  await seedCart();
  const first = await post({ preferredTime: 'SECOND_HALF', idempotencyKey: 'key-1' });
  assert.equal(first.status, 201);
  const cr = first.body.data.callRequest;
  const active = { id: cr.id, callStatus: 'NOT_DONE', preferredTime: 'SECOND_HALF', requestedAt: cr.requestedAt };

  assert.deepEqual((await eligibility()).body.data, { canRequestCallback: false, activeRequest: active, message: PENDING_MESSAGE });

  for (const body of [{ preferredTime: 'EVENING', idempotencyKey: 'key-2' }, { preferredTime: 'EVENING' }]) {
    const blocked = await post(body);
    assert.equal(blocked.status, 409);
    assert.deepEqual(blocked.body, {
      success: false,
      error: { code: 'CALL_REQUEST_PENDING', message: PENDING_MESSAGE, details: { activeRequest: active } },
    });
  }

  const retry = await post({ preferredTime: 'EVENING', idempotencyKey: 'key-1' });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.data.callRequest.id, cr.id);
  assert.equal(await CallRequest.countDocuments(), 1);
});

test('simultaneous POSTs with different keys: exactly one 201, the other 409', async () => {
  await seedCart();
  const results = await Promise.all(
    ['a', 'b', 'c', 'd'].map((k) => post({ preferredTime: 'FIRST_HALF', idempotencyKey: `race-${k}` })),
  );
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [201, 409, 409, 409]);
  for (const r of results.filter((x) => x.status === 409)) assert.equal(r.body.error.code, 'CALL_REQUEST_PENDING');
  assert.equal(await CallRequest.countDocuments({ userId: member._id }), 1);
});

test('the database itself refuses a second pending request for one customer', async () => {
  await seedRequest({ userId: member._id });
  await assert.rejects(seedRequest({ userId: member._id }), (e) => e.code === 11000);
  await seedRequest({ userId: member._id, callStatus: 'DONE' }); // DONE never blocks
});

test('complete releases the lock; a failed complete keeps it', async () => {
  await seedCart();
  const first = await post({ preferredTime: 'FIRST_HALF' });
  const id = first.body.data.callRequest.id;

  assert.equal((await complete(id, { comments: '   ' })).status, 400);
  assert.equal((await eligibility()).body.data.canRequestCallback, false);
  assert.equal((await post({ preferredTime: 'EVENING' })).status, 409);

  assert.equal((await complete(id, { comments: 'Called' })).status, 200);
  assert.equal((await eligibility()).body.data.canRequestCallback, true);
  const next = await post({ preferredTime: 'EVENING' });
  assert.equal(next.status, 201);
  assert.notEqual(next.body.data.callRequest.id, id);
});

test('reopen re-locks the customer', async () => {
  await seedCart();
  const id = (await post({ preferredTime: 'FIRST_HALF' })).body.data.callRequest.id;
  await complete(id, { comments: 'Called' });
  assert.equal((await eligibility()).body.data.canRequestCallback, true);

  assert.equal((await reopen(id)).status, 200);
  const e = (await eligibility()).body.data;
  assert.equal(e.canRequestCallback, false);
  assert.equal(e.activeRequest.id, id);
  assert.equal((await post({ preferredTime: 'EVENING' })).status, 409);
});

test('reopen while the customer has a newer pending request is 409 and changes nothing', async () => {
  await seedCart();
  const oldId = (await post({ preferredTime: 'FIRST_HALF' })).body.data.callRequest.id;
  await complete(oldId, { comments: 'Called' });
  const newId = (await post({ preferredTime: 'EVENING' })).body.data.callRequest.id;

  const res = await reopen(oldId);
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'CALL_REQUEST_PENDING');
  assert.equal(res.body.error.message, 'This customer already has a pending callback request.');

  const old = await CallRequest.findById(oldId).lean();
  assert.equal(old.callStatus, 'DONE');
  assert.equal(old.comments, 'Called');
  assert.ok(old.completedAt);
  assert.deepEqual(old.history, []);
  assert.equal((await CallRequest.findById(newId).lean()).callStatus, 'NOT_DONE');
});

test('eligibility is independent of the cart: an emptied cart still reports pending', async () => {
  const item = await seedCart();
  const id = (await post({ preferredTime: 'FIRST_HALF' })).body.data.callRequest.id;
  await server.request('DELETE', `/api/users/me/cart/${item._id}`, { token: memberToken });

  const e = (await eligibility()).body.data;
  assert.equal(e.canRequestCallback, false);
  assert.equal(e.activeRequest.id, id);
  // A POST with an empty cart reports the pending request, not CART_EMPTY.
  const res = await post({ preferredTime: 'EVENING' });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'CALL_REQUEST_PENDING');
});

test('the lock is per member', async () => {
  const other = await seedUser('919000000002', 'Priya Nair');
  await seedCart();
  await seedCart(other._id);
  assert.equal((await post({ preferredTime: 'FIRST_HALF' })).status, 201);
  assert.equal((await post({ preferredTime: 'FIRST_HALF' }, tokenFor(other))).status, 201);
});

// ─── admin list ──────────────────────────────────────────────────────────────

test('admin list: pagination, latest first, summary over all requests', async () => {
  const base = Date.now() - 10 * 60 * 1000;
  for (let i = 0; i < 60; i += 1) {
    await seedRequest({
      requestedAt: new Date(base + i * 1000),
      customerName: `Member ${i}`,
      callStatus: i < 5 ? 'DONE' : 'NOT_DONE',
    });
  }
  const p1 = await adminGet('');
  assert.equal(p1.status, 200);
  const d = p1.body.data;
  assert.equal(d.items.length, 25);
  assert.equal(d.page, 1);
  assert.equal(d.pageSize, 25);
  assert.equal(d.total, 60);
  assert.equal(d.totalPages, 3);
  assert.equal(d.hasMore, true);
  assert.equal(d.items[0].customerName, 'Member 59');
  assert.deepEqual(d.summary, { total: 60, notDone: 55, done: 5 });

  // A smaller requested size is not honoured: every page holds 25.
  const p2 = await adminGet('?page=2&pageSize=10');
  assert.equal(p2.body.data.items.length, 25);
  assert.equal(p2.body.data.items[0].customerName, 'Member 34');
  assert.equal(p2.body.data.totalPages, 3);
  const p3 = await adminGet('?page=3');
  assert.equal(p3.body.data.items.length, 10);
  assert.equal(p3.body.data.hasMore, false);

  // The summary ignores filters.
  const filtered = await adminGet('?status=DONE');
  assert.equal(filtered.body.data.total, 5);
  assert.deepEqual(filtered.body.data.summary, { total: 60, notDone: 55, done: 5 });

  assert.equal((await adminGet('?pageSize=1000')).body.data.pageSize, 25);
  assert.equal((await adminGet('?page=0')).status, 400);
});

test('admin list: search by name or phone, case-insensitive and regex-escaped', async () => {
  await seedRequest({ customerName: 'Rohit Sharma', phoneNumber: '+919876543210' });
  await seedRequest({ customerName: 'Priya Nair', phoneNumber: '+918888877777' });
  await seedRequest({ customerName: 'A.B (test)', phoneNumber: '+611234567890' });

  const names = async (q) => (await adminGet(`?search=${encodeURIComponent(q)}`)).body.data.items.map((i) => i.customerName);
  assert.deepEqual(await names('rohit'), ['Rohit Sharma']);
  assert.deepEqual(await names('88888'), ['Priya Nair']);
  assert.deepEqual(await names('+61'), ['A.B (test)']);
  assert.deepEqual(await names('(test)'), ['A.B (test)']);
  assert.deepEqual(await names('.*'), []);
});

test('admin list: filters by product, preferred time, status and date range', async () => {
  const otherPlan = await GogetfitPlan.create({
    name: '12 Weeks Plan', planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: 12,
    personsAllowed: 1, pricing: { basePrice: 4999 }, status: 'active',
  });
  await seedRequest({ customerName: 'A', requestedAt: new Date('2026-11-01T06:00:00Z') });
  await seedRequest({
    customerName: 'B',
    preferredTime: 'EVENING',
    callStatus: 'DONE',
    products: [{ productId: otherPlan._id, productName: '12 Weeks Plan' }],
    requestedAt: new Date('2026-11-10T06:00:00Z'),
  });
  // 2026-11-20 23:00 IST is still the business day 2026-11-20.
  await seedRequest({ customerName: 'C', preferredTime: 'SECOND_HALF', requestedAt: new Date('2026-11-20T17:30:00Z') });

  const names = async (q) => (await adminGet(q)).body.data.items.map((i) => i.customerName).sort();
  assert.deepEqual(await names(`?productId=${otherPlan._id}`), ['B']);
  assert.deepEqual(await names(`?productId=${plan._id}`), ['A', 'C']);
  assert.deepEqual(await names('?preferredTime=EVENING'), ['B']);
  assert.deepEqual(await names('?status=NOT_DONE'), ['A', 'C']);
  assert.deepEqual(await names('?from=2026-11-05&to=2026-11-20'), ['B', 'C']);
  assert.deepEqual(await names('?to=2026-11-10'), ['A', 'B']);
  assert.deepEqual(await names('?from=2026-11-10T06:00:00.000Z&to=2026-11-10T06:00:00.000Z'), ['B']);

  // 00:01 IST on 2026-11-21 (18:31 UTC on the 20th) belongs to the 21st, not the 20th.
  await seedRequest({ customerName: 'D', requestedAt: new Date('2026-11-20T18:31:00Z') });
  assert.deepEqual(await names('?from=2026-11-21&to=2026-11-21'), ['D']);
  assert.deepEqual(await names('?from=2026-11-20&to=2026-11-20'), ['C']);
  // 23:59:59.999 IST on the 20th is inclusive.
  await seedRequest({ customerName: 'E', requestedAt: new Date('2026-11-20T18:29:59.999Z') });
  assert.deepEqual(await names('?from=2026-11-20&to=2026-11-20'), ['C', 'E']);

  for (const q of ['?productId=nope', '?preferredTime=NIGHT', '?status=OPEN', '?from=yesterday']) {
    assert.equal((await adminGet(q)).status, 400, q);
  }
});

test('admin get by id: 400 invalid id, 404 missing, 200 found', async () => {
  assert.equal((await adminGet('/not-an-id')).status, 400);
  const missing = await adminGet(`/${new mongoose.Types.ObjectId()}`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'CALL_REQUEST_NOT_FOUND');
  const doc = await seedRequest();
  const found = await adminGet(`/${doc._id}`);
  assert.equal(found.status, 200);
  assert.equal(found.body.data.callRequest.id, String(doc._id));
});

// ─── complete / reopen ───────────────────────────────────────────────────────

test('complete: comments validated, then DONE with comments, completedAt and completedBy', async () => {
  const doc = await seedRequest();
  for (const body of [{}, { comments: '' }, { comments: '   ' }, { comments: 'x'.repeat(501) }, { comments: 5 }]) {
    const res = await complete(doc._id, body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 40));
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
  }
  assert.equal((await CallRequest.findById(doc._id).lean()).callStatus, 'NOT_DONE');

  const ok = await complete(doc._id, { comments: '  Called, will buy next week  ' });
  assert.equal(ok.status, 200);
  const cr = ok.body.data.callRequest;
  assert.equal(cr.callStatus, 'DONE');
  assert.equal(cr.comments, 'Called, will buy next week');
  assert.ok(Date.parse(cr.completedAt) > 0);
  assert.deepEqual(cr.completedBy, { id: String(admin._id), name: 'Admin Asha' });

  const again = await complete(doc._id, { comments: 'overwrite' });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, 'CALL_ALREADY_DONE');
  assert.equal((await CallRequest.findById(doc._id).lean()).comments, 'Called, will buy next week');

  // 500 characters exactly is allowed.
  const other = await seedRequest();
  assert.equal((await complete(other._id, { comments: 'y'.repeat(500) })).status, 200);
});

test('complete: 400 invalid id, 404 missing', async () => {
  assert.equal((await complete('bad', { comments: 'x' })).status, 400);
  const res = await complete(new mongoose.Types.ObjectId(), { comments: 'x' });
  assert.equal(res.status, 404);
});

test('reopen keeps comments, appends history, clears completedAt/By; twice is 409', async () => {
  const doc = await seedRequest();
  await complete(doc._id, { comments: 'No answer' });

  const res = await reopen(doc._id);
  assert.equal(res.status, 200);
  const cr = res.body.data.callRequest;
  assert.equal(cr.callStatus, 'NOT_DONE');
  assert.equal(cr.comments, 'No answer');
  assert.equal(cr.completedAt, null);
  assert.equal(cr.completedBy, null);
  assert.equal(cr.history.length, 1);
  assert.equal(cr.history[0].comments, 'No answer');
  assert.ok(Date.parse(cr.history[0].completedAt) > 0);
  assert.ok(Date.parse(cr.history[0].reopenedAt) > 0);
  assert.deepEqual(cr.history[0].completedBy, { id: String(admin._id), name: 'Admin Asha' });
  assert.deepEqual(cr.history[0].reopenedBy, { id: String(admin._id), name: 'Admin Asha' });

  const twice = await reopen(doc._id);
  assert.equal(twice.status, 409);
  assert.equal(twice.body.error.code, 'CALL_NOT_DONE');

  // A second cycle appends, never replaces.
  await complete(doc._id, { comments: 'Answered' });
  const second = await reopen(doc._id);
  assert.deepEqual(second.body.data.callRequest.history.map((h) => h.comments), ['No answer', 'Answered']);

  assert.equal((await reopen('bad')).status, 400);
  assert.equal((await reopen(new mongoose.Types.ObjectId())).status, 404);
});
