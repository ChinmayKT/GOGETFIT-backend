/**
 * The 25-per-page standard on the coaches directory, coach plans, the plan
 * catalogues, member coupons and My Orders: default and clamped size, exact
 * page contents, search/filter before paging, visibility/ownership kept, and
 * full walks over large datasets (union = dataset, no duplicates).
 */
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import User from '../../src/models/user.model.js';
import Coach from '../../src/models/coach.model.js';
import Coupon from '../../src/models/coupon.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

let server;
let member;
let memberToken;
let adminToken;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const get = (path, token = memberToken) => server.request('GET', path, { token });

let seq = 0;
const userDoc = (overrides = {}) => {
  seq += 1;
  const phone = `91800${String(seq).padStart(7, '0')}`;
  return {
    phone: { raw: phone, normalized: phone },
    profile: { name: overrides.name ?? `User ${seq}`, city: 'Pune' },
    roles: overrides.roles ?? ['user'],
    status: overrides.status ?? 'active',
  };
};

const day = (offset) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  d.setUTCHours(0, 0, 0, 0);
  return d;
};

/** [n] coaches (and their users) inserted in bulk; createdAt spaced 1s apart, oldest first. */
const seedCoaches = async (n, { name = (i) => `Coach ${i}`, status = () => 'active', userStatus = () => 'active', level = 'LEVEL 1' } = {}) => {
  const users = await User.insertMany(Array.from({ length: n }, (_, i) => userDoc({ name: name(i), roles: ['user', 'coach'], status: userStatus(i) })));
  const base = Date.now() - n * 1000;
  return Coach.insertMany(
    users.map((u, i) => ({ userId: u._id, profile: { level }, status: status(i), createdAt: new Date(base + i * 1000) })),
  );
};

const seedPlans = (n, { coachLevel = 'LEVEL 1', name = (i) => `PLAN ${String(i).padStart(4, '0')}` } = {}) =>
  GogetfitPlan.insertMany(
    Array.from({ length: n }, (_, i) => ({
      name: name(i),
      planType: 'Enrollment',
      coachLevel,
      durationWeeks: 12,
      personsAllowed: 1,
      pricing: { basePrice: 1000 + i, reward: null },
      status: 'active',
    })),
  );

/** Walks every page of [path] (which must end in `page=`), checking each page's size. */
const walk = async (path, key, token = memberToken) => {
  const rows = [];
  let pages = 0;
  for (let page = 1; ; page += 1) {
    const res = await get(`${path}${page}`, token);
    assert.equal(res.status, 200, `${path}${page}`);
    const { pagination } = res.body.data;
    const items = res.body.data[key];
    assert.ok(items.length <= 25, `page ${page} has ${items.length}`);
    assert.equal(pagination.pageSize, 25);
    if (pagination.hasMore) assert.equal(items.length, 25, 'a page before the last is full');
    rows.push(...items);
    pages += 1;
    if (!pagination.hasMore) break;
    assert.ok(page < 1000, 'walk never ends');
  }
  return { rows, pages };
};

const assertUnion = (rows, expectedIds) => {
  const ids = rows.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicates');
  assert.deepEqual([...ids].sort(), expectedIds.map(String).sort(), 'union equals the dataset');
};

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  member = await User.create(userDoc({ name: 'Member' }));
  memberToken = tokenFor(member);
  adminToken = tokenFor(await User.create(userDoc({ name: 'Admin', roles: ['user', 'admin'] })));
});

after(async () => {
  await server.close();
  await disconnectTestDb();
});

// ─── GET /api/coaches ────────────────────────────────────────────────────────

test('/coaches: default 25, oversized clamped to 25, malformed size 400', async () => {
  await seedCoaches(30);

  const plain = await get('/api/coaches');
  assert.equal(plain.body.data.coaches.length, 25);
  assert.deepEqual(plain.body.data.pagination, { page: 1, pageSize: 25, total: 30, totalPages: 2, hasMore: true });

  const huge = await get('/api/coaches?pageSize=1000');
  assert.equal(huge.status, 200);
  assert.equal(huge.body.data.coaches.length, 25);

  const page2 = await get('/api/coaches?page=2&pageSize=25');
  assert.equal(page2.body.data.coaches.length, 5);
  assert.equal(page2.body.data.pagination.hasMore, false);

  assert.equal((await get('/api/coaches?pageSize=abc')).status, 400);
  assert.equal((await get('/api/coaches?page=0')).status, 400);
});

test('/coaches: a search match that sits on a later page is found on page 1', async () => {
  // The oldest coach sorts last (newest first), i.e. on page 3 of 60.
  await seedCoaches(60, { name: (i) => (i === 0 ? 'Zara Needlemaker' : `Coach ${i}`) });

  const unfiltered = await get('/api/coaches?page=3');
  assert.ok(unfiltered.body.data.coaches.some((c) => c.user.name === 'Zara Needlemaker'));

  const found = await get('/api/coaches?search=needle&page=1');
  assert.deepEqual(found.body.data.coaches.map((c) => c.user.name), ['Zara Needlemaker']);
  assert.equal(found.body.data.pagination.total, 1);
});

test('/coaches: 1000-coach walk - every page <= 25, union = visible coaches, hidden ones never served', async () => {
  // Every 10th coach profile is inactive, every 10th (offset) account blocked.
  const coaches = await seedCoaches(1000, {
    status: (i) => (i % 10 === 3 ? 'inactive' : 'active'),
    userStatus: (i) => (i % 10 === 7 ? 'blocked' : 'active'),
  });
  const visible = coaches.filter((_, i) => i % 10 !== 3 && i % 10 !== 7).map((c) => c._id);

  const started = Date.now();
  const { rows, pages } = await walk('/api/coaches?pageSize=25&page=', 'coaches');
  const ms = Date.now() - started;
  console.log(`[measure] /coaches walk: ${visible.length} visible of 1000, ${pages} pages in ${ms} ms (${(ms / pages).toFixed(1)} ms/page)`);

  assert.equal(pages, Math.ceil(visible.length / 25));
  assertUnion(rows, visible);
});

test('/coaches: the search is still scoped to visible coaches', async () => {
  await seedCoaches(3, {
    name: (i) => `Needle ${i}`,
    status: (i) => (i === 1 ? 'inactive' : 'active'),
    userStatus: (i) => (i === 2 ? 'blocked' : 'active'),
  });
  // An ordinary member named "Needle" is no coach and must not match.
  await User.create(userDoc({ name: 'Needle Member' }));

  const res = await get('/api/coaches?search=needle');
  assert.deepEqual(res.body.data.coaches.map((c) => c.user.name), ['Needle 0']);
});

// ─── GET /api/admin/coaches ──────────────────────────────────────────────────

test('/admin/coaches: admin only, 25 a page, 120-coach walk with an _id tie-break', async () => {
  assert.equal((await get('/api/admin/coaches')).status, 403);

  // Every coach shares one createdAt: only the _id tie-break keeps pages apart.
  const users = await User.insertMany(Array.from({ length: 120 }, () => userDoc({ roles: ['user', 'coach'] })));
  const at = new Date();
  const coaches = await Coach.insertMany(users.map((u) => ({ userId: u._id, profile: { level: 'LEVEL 1' }, status: 'active', createdAt: at })));

  const first = await get('/api/admin/coaches?pageSize=500', adminToken);
  assert.equal(first.body.data.coaches.length, 25);
  assert.equal(first.body.data.pagination.hasMore, true);

  const { rows, pages } = await walk('/api/admin/coaches?page=', 'coaches', adminToken);
  assert.equal(pages, 5);
  assertUnion(rows, coaches.map((c) => c._id));
});

test('/admin/coaches: search is resolved among coaches only; non-coach users never counted', async () => {
  const coaches = await seedCoaches(40, {
    name: (i) => `Needle ${i}`,
    status: (i) => (i === 0 ? 'inactive' : 'active'),
  });
  // 200 plain members share the name and the phone prefix; none is a coach.
  await User.insertMany(Array.from({ length: 200 }, () => userDoc({ name: 'Needle Member' })));

  const byName = await walk('/api/admin/coaches?search=needle&page=', 'coaches', adminToken);
  assert.equal(byName.pages, 2);
  assertUnion(byName.rows, coaches.map((c) => c._id));

  // A digit search that matches every user's phone still counts coaches only.
  const byPhone = await get('/api/admin/coaches?search=91800', adminToken);
  assert.equal(byPhone.body.data.pagination.total, 40);

  // The status filter narrows the searched coaches too.
  const active = await walk('/api/admin/coaches?search=needle&status=active&page=', 'coaches', adminToken);
  assertUnion(active.rows, coaches.slice(1).map((c) => c._id));
});

// ─── GET /api/coaches/:id/plans, /api/plans/public, /api/admin/gogetfit-plans ─

test('/coaches/:id/plans: 25 a page, only the coach level, full walk', async () => {
  const [coach] = await seedCoaches(1, { level: 'LEVEL 2' });
  const mine = await seedPlans(110, { coachLevel: 'LEVEL 2' });
  await seedPlans(30, { coachLevel: 'LEVEL 1' });

  const huge = await get(`/api/coaches/${coach._id}/plans?pageSize=100`);
  assert.equal(huge.body.data.plans.length, 25);
  assert.deepEqual(huge.body.data.pagination, { page: 1, pageSize: 25, total: 110, totalPages: 5, hasMore: true });

  const { rows, pages } = await walk(`/api/coaches/${coach._id}/plans?page=`, 'plans');
  assert.equal(pages, 5);
  assertUnion(rows, mine.map((p) => p._id));
});

test('/plans/public: default 25 and a full walk of the entry tier', async () => {
  const tier = await seedPlans(60, { coachLevel: 'LEVEL 1' });
  await seedPlans(10, { coachLevel: 'LEVEL 3' });
  const { rows } = await walk('/api/plans/public?page=', 'plans', null);
  assertUnion(rows, tier.map((p) => p._id));
});

test('/admin/gogetfit-plans: search and filter apply before paging; 1000-plan walk', async () => {
  const plans = [
    ...(await seedPlans(500, { coachLevel: 'LEVEL 1' })),
    ...(await seedPlans(500, { coachLevel: 'LEVEL 2', name: (i) => (i === 499 ? 'ZZ NEEDLE PLAN' : `L2 PLAN ${i}`) })),
  ];

  const found = await get('/api/admin/gogetfit-plans?search=needle&page=1', adminToken);
  assert.deepEqual(found.body.data.plans.map((p) => p.name), ['ZZ NEEDLE PLAN']);

  const level2 = await walk('/api/admin/gogetfit-plans?coachLevel=LEVEL%202&page=', 'plans', adminToken);
  assert.equal(level2.rows.length, 500);
  assert.ok(level2.rows.every((p) => p.coachLevel === 'LEVEL 2'));

  const started = Date.now();
  const { rows, pages } = await walk('/api/admin/gogetfit-plans?pageSize=1000&page=', 'plans', adminToken);
  const ms = Date.now() - started;
  console.log(`[measure] /admin/gogetfit-plans walk: 1000 plans, ${pages} pages in ${ms} ms (${(ms / pages).toFixed(1)} ms/page)`);
  assert.equal(pages, 40);
  assertUnion(rows, plans.map((p) => p._id));
});

// ─── GET /api/users/me/coupons ───────────────────────────────────────────────

test('/users/me/coupons: only public valid coupons, 25 a page, walk equals the valid set', async () => {
  const adminId = new mongoose.Types.ObjectId();
  const base = { discount: { type: 'percent', value: 10 }, createdBy: adminId, updatedBy: adminId };
  const valid = await Coupon.insertMany(
    Array.from({ length: 130 }, (_, i) => ({ ...base, code: `OK${i}`, discount: { type: 'percent', value: i % 50 }, validFrom: day(-5), validTo: day(5), visibility: 'public' })),
  );
  await Coupon.insertMany([
    ...Array.from({ length: 40 }, (_, i) => ({ ...base, code: `OLD${i}`, validFrom: day(-20), validTo: day(-10), visibility: 'public' })),
    ...Array.from({ length: 10 }, (_, i) => ({ ...base, code: `SOON${i}`, validFrom: day(10), validTo: day(20), visibility: 'public' })),
    ...Array.from({ length: 10 }, (_, i) => ({ ...base, code: `HID${i}`, validFrom: day(-5), validTo: day(5), visibility: 'private' })),
  ]);

  const first = await get('/api/users/me/coupons');
  assert.equal(first.body.data.coupons.length, 25);
  assert.deepEqual(first.body.data.pagination, { page: 1, pageSize: 25, limit: 25, total: 130, totalPages: 6, hasMore: true });
  assert.equal((await get('/api/users/me/coupons?pageSize=999')).body.data.coupons.length, 25);
  assert.equal((await get('/api/users/me/coupons?page=x')).status, 400);

  const { rows, pages } = await walk('/api/users/me/coupons?page=', 'coupons');
  assert.equal(pages, 6);
  assertUnion(rows, valid.map((c) => c._id));
  // Biggest discount first across the whole set, not per page.
  const values = rows.map((c) => c.discountPercent);
  assert.deepEqual(values, [...values].sort((a, b) => b - a));
});

// ─── GET /api/users/me/enrollments?page= (My Orders) ─────────────────────────

test('/users/me/enrollments?page=: own rows only, 25 a page, same rows and states as the full read', async () => {
  const other = await User.create(userDoc({ name: 'Other' }));
  const [coach] = await seedCoaches(1);
  const [plan] = await seedPlans(1);
  const pay = { amount: 4999, currency: 'INR', originalAmount: 4999, discountPercent: 0, status: 'Success', paidAt: day(-100) };
  const row = (userId, i, overrides = {}) => ({
    userId,
    planId: plan._id,
    coachId: coach._id,
    enrollDate: day(-200 + i),
    hasStarted: false,
    isDeleted: false,
    payment: { ...pay, transactionId: `t_${userId}_${i}` },
    ...overrides,
  });
  // The one live plan is the OLDEST purchase, so it sits on the last page while
  // the unstarted (queued) purchases fill page 1.
  const mine = await EnrolledClient.insertMany([
    row(member._id, 0, { hasStarted: true, startDate: day(-10), endDate: day(60), startedAt: day(-11) }),
    ...Array.from({ length: 59 }, (_, i) => row(member._id, i + 1)),
  ]);
  await EnrolledClient.insertMany([
    row(member._id, 70, { isDeleted: true }),
    ...Array.from({ length: 20 }, (_, i) => row(other._id, i)),
  ]);

  const first = await get('/api/users/me/enrollments?page=1&pageSize=200');
  assert.equal(first.body.data.enrollments.length, 25);
  assert.deepEqual(first.body.data.pagination, { page: 1, pageSize: 25, limit: 25, total: 60, totalPages: 3, hasMore: true });
  assert.equal(first.body.data.enrollments[0].status, 'queued');
  assert.ok(first.body.data.enrollments[0].currentPlanEndDay);

  const { rows, pages } = await walk('/api/users/me/enrollments?page=', 'enrollments');
  assert.equal(pages, 3);
  assertUnion(rows, mine.map((e) => e._id));

  // Exactly what the unpaged read (My Coach, plan status) says, row for row.
  const full = (await get('/api/users/me/enrollments')).body.data.enrollments;
  assert.deepEqual(rows, full);
  assert.equal((await get('/api/users/me/enrollments?page=0')).status, 400);
});
