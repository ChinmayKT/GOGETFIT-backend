/**
 * The 25-per-page standard on the Admin Portal people/commerce lists:
 * /admin/users, /admin/enrolled-clients, /admin/cart-items, /admin/ambassadors
 * (+ referrals, activity), /admin/coupons and /admin/call-requests.
 *
 * Every list is walked page by page over a dataset larger than one page (1000
 * users), with equal sort values on purpose so only the _id tie-breaker keeps
 * pages stable: every page holds at most 25, and the pages together are exactly
 * the dataset - nothing repeated, nothing missing.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import User from '../../src/models/user.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import CartItem from '../../src/models/cart-item.model.js';
import Coupon from '../../src/models/coupon.model.js';
import CallRequest from '../../src/models/call-request.model.js';
import {
  BrandAmbassadorActivity,
  BrandAmbassadorCoupon,
  BrandAmbassadorReferral,
} from '../../src/models/brand-ambassador.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

const USERS = 1000;
const ENROLLMENTS = 120;
const CART_ITEMS = 110;
const AMBASSADORS = 110;
const REFERRALS = 110;
const ACTIVITY = 60;
const COUPONS = 100;
const CALLS = 100;

let server;
let adminToken;
let memberToken;
let members;
let needle;
let ambassadors;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const get = (path, token = adminToken) => server.request('GET', `/api/admin${path}`, { token });
const SAME = new Date('2026-06-01T00:00:00.000Z');
const oid = () => new mongoose.Types.ObjectId();

/**
 * Walks every page of [path] until hasMore is false. Returns the ids and the
 * time it took. Each page must hold at most 25 and say pageSize 25.
 */
const walk = async (path, rowsOf, metaOf = (d) => d.pagination) => {
  const ids = [];
  const started = performance.now();
  let pages = 0;
  for (let page = 1; ; page += 1) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await get(`${path}${sep}page=${page}`);
    assert.equal(res.status, 200, `${path} page ${page}`);
    const rows = rowsOf(res.body.data);
    const meta = metaOf(res.body.data);
    assert.ok(rows.length <= 25, `${path} page ${page} has ${rows.length} rows`);
    assert.equal(meta.pageSize, 25);
    ids.push(...rows.map((r) => r.id));
    pages += 1;
    if (!meta.hasMore) {
      assert.equal(page, meta.totalPages, 'hasMore stops on the last page');
      break;
    }
    assert.equal(rows.length, 25, 'every page before the last is full');
    assert.ok(page < 1000, 'walk terminates');
  }
  return { ids, pages, ms: Math.round(performance.now() - started) };
};

const assertExactly = (ids, expected, label) => {
  assert.equal(new Set(ids).size, ids.length, `${label}: no duplicates`);
  assert.deepEqual([...ids].sort(), [...expected].map(String).sort(), `${label}: nothing missing`);
};

before(async () => {
  await connectTestDb();
  server = await startTestServer();
  await clearTestDb();
  await Promise.all([
    EnrolledClient.deleteMany({}),
    CartItem.deleteMany({}),
    Coupon.deleteMany({}),
    CallRequest.deleteMany({}),
    BrandAmbassadorCoupon.deleteMany({}),
    BrandAmbassadorReferral.deleteMany({}),
    BrandAmbassadorActivity.deleteMany({}),
  ]);

  const admin = await User.create({ phone: { raw: '918100000000', normalized: '918100000000' }, profile: { name: 'Admin' }, roles: ['user', 'admin'], status: 'active' });
  adminToken = tokenFor(admin);

  // 1000 members, all created at the same instant: only _id can order them.
  members = await User.insertMany(
    Array.from({ length: USERS }, (_, i) => ({
      phone: { raw: `9182${String(i).padStart(8, '0')}`, normalized: `9182${String(i).padStart(8, '0')}` },
      profile: { name: i === USERS - 1 ? 'Needle Person' : `Member ${String(i).padStart(4, '0')}` },
      roles: ['user'],
      status: 'active',
      createdAt: SAME,
      updatedAt: SAME,
    })),
    { timestamps: false },
  );
  needle = members[USERS - 1];
  memberToken = tokenFor(members[0]);

  // The needle's rows are inserted first, so by _id they sort last (newest-first lists).
  const owners = [needle, ...members.slice(0, ENROLLMENTS - 1)];
  await EnrolledClient.insertMany(owners.map((u) => ({ userId: u._id, planId: oid(), enrollDate: SAME, isDeleted: false })));
  await CartItem.insertMany(
    [needle, ...members.slice(0, CART_ITEMS - 1)].map((u) => ({ userId: u._id, coachId: oid(), planId: oid(), status: 'active', addedAt: SAME })),
  );
  ambassadors = await BrandAmbassadorCoupon.insertMany(
    members.slice(0, AMBASSADORS).map((u, i) => ({ userId: u._id, couponCode: `GGF${String(i).padStart(4, '0')}`, discountValue: 5, commissionValue: 10, status: 'active', createdAt: SAME })),
  );
  const owner = ambassadors[0];
  await BrandAmbassadorReferral.insertMany(
    members.slice(1, REFERRALS + 1).map((u, i) => ({
      ambassadorCouponId: owner._id,
      ambassadorUserId: owner.userId,
      couponCode: owner.couponCode,
      referredUserId: u._id,
      orderId: oid(),
      planId: oid(),
      planNameSnapshot: 'Plan',
      originalPlanAmount: 1000,
      discountPercent: 5,
      discountAmount: 50,
      finalPaidAmount: 950,
      currency: 'INR',
      paymentId: `pay_${i}`,
      paymentStatus: i === REFERRALS - 1 ? 'Failed' : 'Success',
      referralStatus: 'successful',
      purchasedAt: SAME,
      commissionPercent: 10,
      grossCommission: 95,
      tdsPercent: 5,
      tdsAmount: 5,
      netCommission: 90,
      commissionStatus: 'pending',
      payoutPeriod: '2026-06',
    })),
  );
  await BrandAmbassadorActivity.insertMany(
    Array.from({ length: ACTIVITY }, () => ({ ambassadorCouponId: owner._id, entityType: 'ambassador', entityId: owner._id, action: 'activated', actorRole: 'system', at: SAME })),
  );
  await Coupon.insertMany(
    Array.from({ length: COUPONS }, (_, i) => ({ code: `CODE${String(i).padStart(3, '0')}`, discount: { type: 'percent', value: 5 }, validFrom: SAME, validTo: new Date('2099-01-01T00:00:00.000Z'), description: i === COUPONS - 1 ? 'needle sale' : 'x' })),
  );
  await CallRequest.insertMany(
    Array.from({ length: CALLS }, (_, i) => ({
      userId: oid(),
      customerName: i === 0 ? 'Needle Caller' : `Caller ${i}`,
      phoneNumber: `+91900000${String(i).padStart(4, '0')}`,
      products: [{ productId: oid(), productName: 'Plan', quantity: 1 }],
      preferredTime: 'FIRST_HALF',
      requestedAt: SAME,
    })),
  );
});

after(async () => {
  await server.close();
  await disconnectTestDb();
});

test('/admin/users: 25 by default, oversized clamped, 1000-row walk with tied sort values is exact', async (t) => {
  const first = await get('/users');
  assert.equal(first.body.data.users.length, 25);
  assert.deepEqual(
    { ...first.body.data.pagination },
    { page: 1, pageSize: 25, total: USERS + 1, totalPages: Math.ceil((USERS + 1) / 25), hasMore: true },
  );
  assert.equal((await get('/users?pageSize=500')).body.data.users.length, 25, 'oversized request clamped');
  assert.equal((await get('/users?pageSize=abc')).status, 400, 'malformed size still refused');

  const all = await walk('/users', (d) => d.users);
  t.diagnostic(`users walk: ${all.ids.length} rows, ${all.pages} pages, ${all.ms} ms`);
  assertExactly(all.ids, [...members.map((m) => m._id), (await User.findOne({ roles: 'admin' }))._id], 'users');

  // Every member's status is equal, so only _id orders a status sort.
  const byStatus = await walk('/users?sortKey=status&sortDir=asc', (d) => d.users);
  assert.equal(byStatus.ids.length, USERS + 1);
  assert.equal(new Set(byStatus.ids).size, USERS + 1);

  // Search runs before paging: the needle (last by _id) is found on page 1.
  const found = await get('/users?search=needle');
  assert.deepEqual(found.body.data.users.map((u) => u.id), [String(needle._id)]);
  assert.equal(found.body.data.pagination.total, 1);
});

test('/admin/enrolled-clients: walk, joined search, groupBy=user walk', async (t) => {
  const all = await walk('/enrolled-clients', (d) => d.enrolledClients);
  t.diagnostic(`enrolled-clients walk: ${all.ids.length} rows, ${all.pages} pages, ${all.ms} ms`);
  assertExactly(all.ids, (await EnrolledClient.find({}, { _id: 1 }).lean()).map((d) => d._id), 'enrolled-clients');
  // Joined fields still come back on a page cut before the join.
  const page = await get('/enrolled-clients');
  assert.ok(page.body.data.enrolledClients.every((r) => r.client?.name), 'client names are joined onto the page');

  const found = await get('/enrolled-clients?search=needle');
  assert.equal(found.body.data.enrolledClients.length, 1);
  assert.equal(found.body.data.enrolledClients[0].client.id, String(needle._id));

  const grouped = await walk('/enrolled-clients?groupBy=user', (d) => d.enrolledClients);
  assert.equal(grouped.ids.length, ENROLLMENTS);
  assert.equal(new Set(grouped.ids).size, ENROLLMENTS);
  assert.equal((await get('/enrolled-clients?pageSize=1000')).body.data.pagination.pageSize, 25);
});

test('/admin/cart-items: date sort joins only the page; name sort and search join first', async (t) => {
  const all = await walk('/cart-items', (d) => d.cartItems);
  t.diagnostic(`cart-items walk: ${all.ids.length} rows, ${all.pages} pages, ${all.ms} ms`);
  assertExactly(all.ids, (await CartItem.find({}, { _id: 1 }).lean()).map((d) => d._id), 'cart-items');
  assert.ok((await get('/cart-items')).body.data.cartItems.every((r) => r.user?.name), 'member joined onto the page');

  const byName = await walk('/cart-items?sortKey=userName&sortDir=asc', (d) => d.cartItems);
  assert.equal(new Set(byName.ids).size, CART_ITEMS);
  const firstName = (await get('/cart-items?sortKey=userName&sortDir=asc')).body.data.cartItems[0].user.name;
  assert.equal(firstName, 'Member 0000', 'name sort runs over the whole set');

  const found = await get('/cart-items?search=needle');
  assert.deepEqual(found.body.data.cartItems.map((r) => r.user.id), [String(needle._id)]);
});

test('/admin/ambassadors, referrals and activity: 25 a page, filters before paging, exact walks', async (t) => {
  const all = await walk('/ambassadors', (d) => d.ambassadors);
  t.diagnostic(`ambassadors walk: ${all.ids.length} rows, ${all.pages} pages, ${all.ms} ms`);
  assertExactly(all.ids, ambassadors.map((a) => a._id), 'ambassadors');
  assert.equal((await get('/ambassadors?pageSize=1000')).status, 200, 'the old validator max no longer refuses');
  assert.equal((await get('/ambassadors?pageSize=1000')).body.data.ambassadors.length, 25);
  assert.equal((await get('/ambassadors?pageSize=0')).status, 400);

  const byTotals = await walk('/ambassadors?sortKey=successfulReferrals', (d) => d.ambassadors);
  assert.equal(new Set(byTotals.ids).size, AMBASSADORS);
  const top = (await get('/ambassadors?sortKey=successfulReferrals')).body.data.ambassadors[0];
  assert.equal(top.couponCode, 'GGF0000', 'totals sort runs over the whole set');
  assert.equal(top.successfulReferrals, REFERRALS);

  const last = (await get('/ambassadors?search=GGF0109')).body.data.ambassadors;
  assert.deepEqual(last.map((a) => a.couponCode), ['GGF0109']);

  const owner = ambassadors[0]._id;
  const refs = await walk(`/ambassadors/${owner}/referrals`, (d) => d.referrals);
  t.diagnostic(`referrals walk: ${refs.ids.length} rows, ${refs.pages} pages, ${refs.ms} ms`);
  assertExactly(refs.ids, (await BrandAmbassadorReferral.find({}, { _id: 1 }).lean()).map((d) => d._id), 'referrals');
  assert.equal((await get(`/ambassadors/${owner}/referrals?pageSize=1000`)).body.data.referrals.length, 25);
  // A customer search needs the join first; the last referral is found on page 1.
  const found = (await get(`/ambassadors/${owner}/referrals?search=${encodeURIComponent('Member 0110')}`)).body.data.referrals;
  assert.deepEqual(found.map((r) => r.paymentId), ['pay_109']);
  assert.equal((await get(`/ambassadors/${ambassadors[1]._id}/referrals`)).body.data.referrals.length, 0, 'scoped to the ambassador');
  assert.equal((await get(`/ambassadors/${oid()}/referrals`)).status, 404);

  // The summary cards and the Plan filter have their own endpoints: no list page is built for them.
  const summary = (await get('/ambassadors/summary')).body.data;
  assert.deepEqual(Object.keys(summary), ['summary']);
  assert.deepEqual(summary.summary, (await get('/ambassadors')).body.data.summary);
  const plans = (await get(`/ambassadors/${owner}/referral-plans`)).body.data;
  assert.deepEqual(plans, { plans: (await get(`/ambassadors/${owner}/referrals`)).body.data.plans });

  const activity = await walk(`/ambassadors/${owner}/activity`, (d) => d.activity);
  assert.equal(activity.ids.length, ACTIVITY);
  assert.equal(new Set(activity.ids).size, ACTIVITY);
  assert.equal(activity.pages, 3);
});

test('/admin/coupons and /admin/call-requests: exact walks, search before paging', async (t) => {
  const coupons = await walk('/coupons', (d) => d.coupons);
  t.diagnostic(`coupons walk: ${coupons.ids.length} rows, ${coupons.pages} pages, ${coupons.ms} ms`);
  assertExactly(coupons.ids, (await Coupon.find({}, { _id: 1 }).lean()).map((d) => d._id), 'coupons');
  assert.deepEqual((await get('/coupons?search=needle')).body.data.coupons.map((c) => c.code), ['CODE099']);

  const calls = await walk('/call-requests', (d) => d.items, (d) => d);
  t.diagnostic(`call-requests walk: ${calls.ids.length} rows, ${calls.pages} pages, ${calls.ms} ms`);
  assertExactly(calls.ids, (await CallRequest.find({}, { _id: 1 }).lean()).map((d) => d._id), 'call-requests');
  assert.deepEqual((await get('/call-requests?search=needle')).body.data.items.map((c) => c.customerName), ['Needle Caller']);
  assert.equal((await get('/call-requests?pageSize=1000')).body.data.pageSize, 25);
});

test('every list stays admin-only', async () => {
  const owner = ambassadors[0]._id;
  for (const path of ['/users', '/enrolled-clients', '/cart-items', '/ambassadors', `/ambassadors/${owner}/referrals`, `/ambassadors/${owner}/activity`, '/ambassadors/summary', `/ambassadors/${owner}/referral-plans`, '/coupons', '/call-requests', '/share-analytics', '/share-analytics/users', '/share-analytics/contents']) {
    assert.equal((await get(path, memberToken)).status, 403, path);
    assert.equal((await server.request('GET', `/api/admin${path}`)).status, 401, path);
  }
});
