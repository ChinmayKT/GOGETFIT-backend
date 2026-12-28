import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';

import Coach from '../../src/models/coach.model.js';
import DailyUpdate from '../../src/models/daily-update.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import User from '../../src/models/user.model.js';
import { businessDayOf, startOfBusinessDay } from '../../src/utils/business-date.js';
import { PAGE_SIZE } from '../../src/utils/pagination.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * The 25-a-page standard on the coach roster and overview lists:
 *   GET /api/coach/clients (All, Pending, Queued, Active, Expired, Stopped; search; sort)
 *   GET /api/coach/needs-attention (+ the dashboard's count)
 *   GET /api/admin/coaches/:id/clients
 * Every list: 25 per page, larger sizes clamped, search / filter applied
 * before the page is cut, and a full walk returns every row exactly once.
 */
let server;
let plan;
let coachA;
let coachB;
let coachAToken;
let coachBToken;
let adminToken;

const DAY = 24 * 60 * 60 * 1000;
const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });

let seq = 0;
const userDoc = (name, roles = ['user', 'client']) => {
  seq += 1;
  const phone = `9183${String(seq).padStart(8, '0')}`;
  return { phone: { raw: phone, normalized: phone }, profile: { name: name ?? `Member ${String(seq).padStart(5, '0')}`, email: `p${seq}@example.com` }, roles, status: 'active' };
};

const STATES = () => {
  const now = Date.now();
  return {
    active: { hasStarted: true, startDate: new Date(now - 20 * DAY), endDate: new Date(now + 30 * DAY) },
    pending: { hasStarted: false, startDate: null, endDate: null },
    ended: { hasStarted: true, startDate: new Date(now - 200 * DAY), endDate: new Date(now - 100 * DAY) },
    stopped: { hasStarted: true, startDate: new Date(now - 20 * DAY), endDate: new Date(now + 30 * DAY), stoppedAt: new Date(now - DAY) },
  };
};

let txn = 0;
/**
 * [count] members, one enrollment each with [coach] in state [kind], member i
 * enrolled i minutes before the previous one (so "Recent" is creation order).
 * Bulk-inserted: the large walks stay cheap.
 */
const seed = async (coach, count, kind = 'active', { names } = {}) => {
  const users = await User.insertMany(Array.from({ length: count }, (_, i) => userDoc(names?.[i])));
  const base = Date.now() - 5 * DAY;
  const state = STATES()[kind];
  const docs = await EnrolledClient.insertMany(users.map((u, i) => {
    txn += 1;
    return {
      userId: u._id,
      planId: plan._id,
      coachId: coach._id,
      enrollDate: new Date(base - txn * 60_000),
      isDeleted: false,
      ...state,
      payment: { transactionId: `pay_page_${txn}`, amount: 4999, currency: 'INR', status: 'Success' },
    };
  }));
  return { users, docs };
};

const get = (path, token) => server.request('GET', path, { token });

/** Every page of [path] (which has no ?page) until hasMore is false. */
const walk = async (path, token, rowsOf) => {
  const pages = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let page = 1; page < 500; page += 1) {
    const res = await get(`${path}${sep}page=${page}`, token);
    assert.equal(res.status, 200, `${path} page ${page}`);
    pages.push(rowsOf(res.body.data));
    if (!res.body.data.pagination.hasMore) return pages;
  }
  throw new Error('never ended');
};

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  plan = await GogetfitPlan.create({
    name: '12 WEEKS GOGETFIT PLAN',
    planType: 'Enrollment',
    coachLevel: 'LEVEL 1',
    durationWeeks: 12,
    personsAllowed: 1,
    pricing: { basePrice: 4999, reward: 0 },
  });
  const [ua, ub, admin] = await User.insertMany([userDoc('Coach A', ['user', 'coach']), userDoc('Coach B', ['user', 'coach']), userDoc('Admin', ['user', 'admin'])]);
  coachA = await Coach.create({ userId: ua._id, profile: { level: 'LEVEL 1' } });
  coachB = await Coach.create({ userId: ub._id, profile: { level: 'LEVEL 1' } });
  coachAToken = tokenFor(ua);
  coachBToken = tokenFor(ub);
  adminToken = tokenFor(admin);
});

after(async () => {
  await server.close();
  await disconnectTestDb();
});

// ---- GET /api/coach/clients ---------------------------------------------------

test('clients: 25 by default, an oversized request is clamped to 25, page 2 continues', async () => {
  await seed(coachA, 30);

  const first = await get('/api/coach/clients', coachAToken);
  const big = await get('/api/coach/clients?pageSize=500', coachAToken);
  const second = await get('/api/coach/clients?page=2', coachAToken);

  assert.equal(PAGE_SIZE, 25);
  assert.equal(first.body.data.clients.length, 25);
  assert.equal(first.body.data.pagination.pageSize, 25);
  assert.equal(first.body.data.pagination.hasMore, true);
  assert.equal(big.status, 200);
  assert.equal(big.body.data.clients.length, 25, 'clamped, not 500');
  assert.equal(second.body.data.clients.length, 5);
  assert.equal(second.body.data.pagination.hasMore, false);
  const ids = [...first.body.data.clients, ...second.body.data.clients].map((r) => r.enrollmentId);
  assert.equal(new Set(ids).size, 30);
  // The summary is computed for page 1 only.
  assert.equal(first.body.data.summary.total, 30);
  assert.equal(second.body.data.summary, null);
});

test('clients: a 1000-member walk returns every member exactly once, never more than 25 a page', async () => {
  const { users } = await seed(coachA, 1000);
  const started = performance.now();
  const pages = await walk('/api/coach/clients', coachAToken, (d) => d.clients.map((r) => r.client.userId));
  const ms = performance.now() - started;
  console.log(`[measure] /coach/clients 1000-member walk: ${pages.length} pages in ${ms.toFixed(0)} ms (${(ms / pages.length).toFixed(1)} ms/page)`);

  assert.equal(pages.length, 40);
  assert.ok(pages.every((p) => p.length <= 25));
  assert.ok(pages.slice(0, -1).every((p) => p.length === 25));
  const all = pages.flat();
  assert.equal(all.length, 1000, 'no duplicates');
  assert.deepEqual(new Set(all), new Set(users.map((u) => String(u._id))), 'nothing missing');

  // The costlier orders: sort=name and a search matching everyone each add a
  // roster-wide User read per page (see the ponytail note in the service).
  for (const query of ['sort=name', 'search=member', 'search=member&sort=name']) {
    const t0 = performance.now();
    const walked = await walk(`/api/coach/clients?${query}`, coachAToken, (d) => d.clients.map((r) => r.client.userId));
    const took = performance.now() - t0;
    console.log(`[measure] /coach/clients 1000-member walk (${query}): ${walked.length} pages in ${took.toFixed(0)} ms (${(took / walked.length).toFixed(1)} ms/page)`);
    assert.ok(walked.every((p) => p.length <= 25));
    assert.deepEqual(new Set(walked.flat()), new Set(users.map((u) => String(u._id))), query);
    assert.equal(walked.flat().length, 1000, query);
  }
});

test('clients: search runs on the whole roster - a match on a later page is found on page 1', async () => {
  await seed(coachA, 40);
  // Whoever the unsearched list puts on page 2 becomes the needle.
  const page2 = await get('/api/coach/clients?page=2', coachAToken);
  const needle = page2.body.data.clients[0].client.userId;
  await User.updateOne({ _id: needle }, { $set: { 'profile.name': 'Zed Needle' } });
  const page1 = await get('/api/coach/clients?page=1', coachAToken);
  assert.ok(!page1.body.data.clients.some((r) => r.client.userId === needle), 'not on page 1 unsearched');

  const res = await get('/api/coach/clients?search=needle', coachAToken);
  assert.deepEqual(res.body.data.clients.map((r) => r.client.userId), [needle]);
  assert.equal(res.body.data.pagination.total, 1);
});

test('clients: Active / Expired / Stopped filter the whole roster before paging, with server totals', async () => {
  await seed(coachA, 30, 'active');
  await seed(coachA, 27, 'ended'); // older: all beyond the first All page
  await seed(coachA, 2, 'stopped');

  const expired = await walk('/api/coach/clients?status=expired', coachAToken, (d) => d.clients);
  assert.deepEqual(expired.map((p) => p.length), [25, 2]);
  assert.ok(expired.flat().every((r) => r.status === 'inactive'));

  const active = await get('/api/coach/clients?status=active', coachAToken);
  assert.equal(active.body.data.pagination.total, 30);
  assert.ok(active.body.data.clients.every((r) => r.lifecycle === 'active'));

  const stopped = await get('/api/coach/clients?status=stopped', coachAToken);
  assert.equal(stopped.body.data.pagination.total, 2);
  assert.ok(stopped.body.data.clients.every((r) => r.status === 'stopped'));
});

test('clients: Pending is paged per plan, 25 a page, each plan once', async () => {
  const { docs } = await seed(coachA, 60, 'pending');
  const pages = await walk('/api/coach/clients?status=pending', coachAToken, (d) => d.clients.map((r) => r.enrollmentId));
  assert.deepEqual(pages.map((p) => p.length), [25, 25, 10]);
  assert.deepEqual(new Set(pages.flat()), new Set(docs.map((d) => String(d._id))));
  assert.equal(pages.flat().length, 60);
});

test('clients: sort=name orders the whole roster A-Z across pages', async () => {
  const names = Array.from({ length: 30 }, (_, i) => `Name ${String(29 - i).padStart(2, '0')}`);
  await seed(coachA, 30, 'active', { names });
  const pages = await walk('/api/coach/clients?sort=name', coachAToken, (d) => d.clients.map((r) => r.client.name));
  const all = pages.flat();
  assert.deepEqual(all, [...names].sort());
  const planStart = await walk('/api/coach/clients?sort=planStart', coachAToken, (d) => d.clients.map((r) => Date.parse(r.startDate)));
  assert.equal(planStart.flat().length, 30);

  const bad = await get('/api/coach/clients?sort=random', coachAToken);
  assert.equal(bad.status, 400);
});

test('clients: a page number never crosses coaches', async () => {
  await seed(coachA, 30);
  const { users } = await seed(coachB, 3);
  const mine = new Set(users.map((u) => String(u._id)));

  for (const page of [1, 2, 3]) {
    const res = await get(`/api/coach/clients?page=${page}&coachId=${coachA._id}`, coachBToken);
    assert.ok(res.body.data.clients.every((r) => mine.has(r.client.userId)), `page ${page}`);
  }
  assert.equal((await get('/api/coach/clients', coachBToken)).body.data.pagination.total, 3);
});

// ---- GET /api/coach/needs-attention ---------------------------------------------

test('needs attention: 25 a page with the whole count; the dashboard counts the same list', async () => {
  // Started 20 days ago, never submitted: both updates overdue.
  const { users } = await seed(coachA, 60, 'active');

  const pages = await walk('/api/coach/needs-attention?pageSize=999', coachAToken, (d) => {
    assert.equal(d.count, 60);
    return d.clients.map((r) => r.client.userId);
  });
  assert.deepEqual(pages.map((p) => p.length), [25, 25, 10]);
  assert.deepEqual(new Set(pages.flat()), new Set(users.map((u) => String(u._id))));
  assert.equal(pages.flat().length, 60, 'no member twice');

  const dash = await get('/api/coach/dashboard', coachAToken);
  assert.equal(dash.body.data.attention, 60);

  // Another coach's members never appear.
  const other = await get('/api/coach/needs-attention', coachBToken);
  assert.equal(other.body.data.count, 0);
  assert.deepEqual(other.body.data.clients, []);
});

/** Every page of a cursor list: follows nextCursor until it is null. */
const walkCursor = async (path, token, rowsOf) => {
  const pages = [];
  const sep = path.includes('?') ? '&' : '?';
  let cursor = null;
  for (let i = 0; i < 500; i += 1) {
    const res = await get(cursor ? `${path}${sep}cursor=${encodeURIComponent(cursor)}` : path, token);
    assert.equal(res.status, 200, `${path} cursor ${cursor}`);
    pages.push(rowsOf(res.body.data));
    cursor = res.body.data.nextCursor;
    assert.equal(res.body.data.pagination.hasMore, cursor !== null);
    if (!cursor) return pages;
  }
  throw new Error('never ended');
};

test('needs attention: a keyset cursor walk returns every member once, and a member leaving the list never hides the next one', async () => {
  const { users } = await seed(coachA, 60, 'active');
  const ids = (d) => d.clients.map((r) => r.client.userId);

  const pages = await walkCursor('/api/coach/needs-attention?pageSize=500', coachAToken, ids);
  assert.deepEqual(pages.map((p) => p.length), [25, 25, 10]);
  const ranking = pages.flat();
  assert.deepEqual(new Set(ranking), new Set(users.map((u) => String(u._id))));
  assert.equal(ranking.length, 60, 'no member twice');

  // Page 1 is on screen; then one of its members submits today's Daily
  // Update and drops out of the "both overdue" group (to the end of the list).
  const first = await get('/api/coach/needs-attention', coachAToken);
  assert.deepEqual(ids(first.body.data), ranking.slice(0, 25));
  const today = businessDayOf(new Date());
  await DailyUpdate.create({
    clientId: ranking[3],
    date: today,
    timezone: 'Asia/Kolkata',
    activity: { weightKg: 80, workoutMinutes: 30, steps: 6000 },
    calorieIn: { consumed: { calories: 1800, protein: 110, carbs: 200, fat: 60 }, targets: null },
    submittedAt: startOfBusinessDay(today),
  });

  const next = await get(`/api/coach/needs-attention?cursor=${encodeURIComponent(first.body.data.nextCursor)}`, coachAToken);
  assert.equal(next.status, 200);
  assert.deepEqual(ids(next.body.data).slice(0, 25), ranking.slice(25, 50), 'rank 26 is still the next one shown');
  // An offset page 2 would have started one later and hidden rank 26.
  const offset = await get('/api/coach/needs-attention?page=2', coachAToken);
  assert.equal(ids(offset.body.data)[0], ranking[26]);

  // A forged or malformed cursor is a 400, never another coach's rows.
  for (const bad of ['x', '1_5', `2_1_${ranking[0]}`, '1_1_zzzzzzzzzzzzzzzzzzzzzzzz']) {
    const res = await get(`/api/coach/needs-attention?cursor=${encodeURIComponent(bad)}`, coachAToken);
    assert.equal(res.status, 400, bad);
  }
  const otherCoach = await get(`/api/coach/needs-attention?cursor=${encodeURIComponent(first.body.data.nextCursor)}`, coachBToken);
  assert.deepEqual(otherCoach.body.data.clients, [], "a cursor never reaches another coach's members");
});

// ---- GET /api/admin/coaches/:id/clients -------------------------------------------

test('admin coach clients: 25 a page, clamped, newest first, every enrollment once', async () => {
  const { docs } = await seed(coachA, 110);
  await seed(coachB, 4);

  const big = await get(`/api/admin/coaches/${coachA._id}/clients?pageSize=1000`, adminToken);
  assert.equal(big.body.data.enrollments.length, 25);
  assert.equal(big.body.data.pagination.total, 110);
  assert.equal(big.body.data.summary.totalEnrollments, 110, 'the summary is the whole coach');
  const second = await get(`/api/admin/coaches/${coachA._id}/clients?page=2`, adminToken);
  assert.equal(second.body.data.summary, null, 'the summary comes with page 1 only');
  assert.equal(second.body.data.enrollments.length, 25);

  const started = performance.now();
  const pages = await walk(`/api/admin/coaches/${coachA._id}/clients`, adminToken, (d) => d.enrollments);
  console.log(`[measure] /admin/coaches/:id/clients 110-row walk: ${pages.length} pages in ${(performance.now() - started).toFixed(0)} ms`);
  assert.deepEqual(pages.map((p) => p.length), [25, 25, 25, 25, 10]);
  const all = pages.flat();
  assert.deepEqual(new Set(all.map((r) => r.enrollmentId)), new Set(docs.map((d) => String(d._id))));
  assert.equal(all.length, 110);
  assert.ok(all.every((r) => r.coachId === String(coachA._id)), 'never another coach');
  const dates = all.map((r) => Date.parse(r.enrollDate));
  assert.deepEqual([...dates].sort((a, b) => b - a), dates, 'newest first across pages');

  const asCoach = await get(`/api/admin/coaches/${coachA._id}/clients`, coachAToken);
  assert.equal(asCoach.status, 403, 'admins only');
});
