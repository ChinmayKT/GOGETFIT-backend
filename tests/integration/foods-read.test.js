import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';

import Food from '../../src/models/food.model.js';
import User from '../../src/models/user.model.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * GET /api/foods - the canonical Food database, read-only, for any signed-in
 * user (the coach's Add to Meal, the member's Add Food). The admin list's own
 * query and rows, active foods only, no writes.
 */
let server;
let memberToken;
let coachToken;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const seedUser = (phone, roles) =>
  User.create({ phone: { raw: phone, normalized: phone }, profile: { name: phone }, roles, status: 'active' });

let seq = 0;
const seedFood = (overrides = {}) => {
  seq += 1;
  return Food.create({
    name: `Food ${String(seq).padStart(3, '0')}`,
    foodType: 'Vegetarian',
    brand: null,
    servingUnit: 'Grams',
    servingQuantity: 100,
    calories: 100,
    fat: 1,
    carbs: 2,
    protein: 3,
    ...overrides,
  });
};

/** [n] foods in one insert, named on from the current sequence; [each](i) adds fields. */
const seedFoods = (n, each = () => ({})) =>
  Food.insertMany(Array.from({ length: n }, (_, i) => {
    seq += 1;
    return {
      name: `Food ${String(seq).padStart(4, '0')}`, foodType: 'Vegetarian', brand: null, servingUnit: 'Grams',
      servingQuantity: 100, calories: 100, fat: 1, carbs: 2, protein: 3, createdAt: new Date(Date.UTC(2026, 0, 1) + seq * 1000), ...each(i),
    };
  }));

const foods = (qs = '', token = memberToken) => server.request('GET', `/api/foods${qs}`, { token });

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  seq = 0;
  memberToken = tokenFor(await seedUser('919100000001', ['user', 'client']));
  coachToken = tokenFor(await seedUser('919100000002', ['user', 'coach']));
});

after(async () => {
  await server.close();
  await disconnectTestDb();
});

test('any signed-in user can read it; no token is 401', async () => {
  await seedFood();

  assert.equal((await foods('', memberToken)).status, 200);
  assert.equal((await foods('', coachToken)).status, 200);
  assert.equal((await server.request('GET', '/api/foods')).status, 401);
});

test('paged on the server, 25 a page, in the admin list\'s shape and rows', async () => {
  await seedFoods(60);

  const res = await foods('?page=2');

  assert.deepEqual(res.body.data.pagination, { page: 2, pageSize: 25, limit: 25, total: 60, totalPages: 3, hasMore: true });
  assert.equal(res.body.data.foods.length, 25);
  const [row] = res.body.data.foods;
  assert.equal(row.name, 'Food 0035', 'newest first, as the admin list');
  for (const key of ['id', 'name', 'foodType', 'brand', 'servingUnit', 'servingQuantity', 'calories', 'fat', 'carbs', 'protein', 'image']) {
    assert.ok(key in row, key);
  }
  const last = await foods('?page=3');
  assert.equal(last.body.data.foods.length, 10);
  assert.equal(last.body.data.pagination.hasMore, false);
  assert.deepEqual((await foods('?page=4')).body.data.foods, [], 'past the end: empty, not an error');
});

test('every page size request is 25: default, smaller, oversized (clamped, not refused)', async () => {
  await seedFoods(30);
  for (const qs of ['', '?pageSize=20', '?pageSize=100', '?pageSize=5000', '?limit=1']) {
    const res = await foods(qs);
    assert.equal(res.status, 200, qs);
    assert.equal(res.body.data.foods.length, 25, qs);
    assert.equal(res.body.data.pagination.pageSize, 25, qs);
  }
  assert.equal((await foods('?pageSize=abc')).status, 400);
});

test('search runs before paging: a match that would sit on a later page is found on page 1', async () => {
  await seedFoods(1, () => ({ name: 'Quinoa Bowl' }));
  await seedFoods(80);
  // Unsearched, the oldest food is on page 4.
  assert.ok(!(await foods()).body.data.foods.some((f) => f.name === 'Quinoa Bowl'));
  const res = await foods('?search=quinoa');
  assert.deepEqual(res.body.data.foods.map((f) => f.name), ['Quinoa Bowl']);
  assert.deepEqual(res.body.data.pagination, { page: 1, pageSize: 25, limit: 25, total: 1, totalPages: 1, hasMore: false });
});

test('a large catalogue (1000) walks in pages of 25; the union is every active food once', async () => {
  const all = await seedFoods(1000, (i) => ({ protein: i % 7, ...(i % 50 === 0 ? { status: 'archived' } : {}) }));
  const active = all.filter((f) => f.status !== 'archived').map((f) => String(f._id));
  for (const qs of ['', '&sortBy=protein&sortOrder=desc']) {
    const seen = [];
    const started = performance.now();
    let page = 1;
    let hasMore = true;
    while (hasMore) {
      const res = await foods(`?page=${page}${qs}`);
      assert.ok(res.body.data.foods.length <= 25);
      seen.push(...res.body.data.foods.map((f) => f.id));
      ({ hasMore } = res.body.data.pagination);
      page += 1;
    }
    console.log(`foods walk (${qs || 'default order'}): ${active.length} foods in ${page - 1} pages, ${(performance.now() - started).toFixed(1)} ms`);
    assert.equal(page - 1, 40);
    assert.equal(new Set(seen).size, seen.length, 'no duplicates');
    assert.deepEqual([...seen].sort(), [...active].sort(), 'none missing');
  }
});

test('ids: only those foods (My Favourites), still searched, sorted and paged 25 at a time; active only', async () => {
  const many = await seedFoods(60, (i) => ({ protein: i }));
  const [gone] = await seedFoods(1, () => ({ name: 'Gone', status: 'archived' }));
  await seedFoods(30);
  const favourites = [...many.slice(0, 40).map((f) => String(f._id)), String(gone._id)];

  const page1 = await foods(`?ids=${favourites.join(',')}&sortBy=protein&sortOrder=desc`);
  assert.equal(page1.status, 200);
  assert.deepEqual(page1.body.data.pagination, { page: 1, pageSize: 25, limit: 25, total: 40, totalPages: 2, hasMore: true });
  assert.deepEqual(page1.body.data.foods.map((f) => f.protein), Array.from({ length: 25 }, (_, i) => 39 - i));
  const page2 = await foods(`?ids=${favourites.join(',')}&sortBy=protein&sortOrder=desc&page=2`);
  assert.equal(page2.body.data.foods.length, 15);
  const union = [...page1.body.data.foods, ...page2.body.data.foods].map((f) => f.id);
  assert.deepEqual([...union].sort(), favourites.slice(0, 40).sort(), 'every favourite once; the archived one never');

  // No sort asked: an ids list reads A to Z by name across pages (as My Favourites always has).
  const byName = [];
  for (const page of [1, 2]) {
    byName.push(...(await foods(`?ids=${favourites.join(',')}&page=${page}`)).body.data.foods.map((f) => f.name));
  }
  assert.equal(byName.length, 40);
  assert.deepEqual(byName, [...byName].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), 'A to Z');

  const searched = await foods(`?ids=${favourites.join(',')}&search=${encodeURIComponent(many[3].name)}`);
  assert.deepEqual(searched.body.data.foods.map((f) => f.id), [String(many[3]._id)]);
  assert.deepEqual((await foods(`?ids=${String(many[50]._id)}`)).body.data.foods.map((f) => f.id), [String(many[50]._id)]);

  for (const bad of ['nope', `${String(many[0]._id)},123`, Array.from({ length: 501 }, (_, i) => i.toString(16).padStart(24, '0')).join(',')]) {
    assert.equal((await foods(`?ids=${bad}`)).status, 400);
  }
  assert.equal((await foods('?ids=a&ids=b')).status, 400, 'one list only');
});

test('search (name or brand) and foodType filter run on the server', async () => {
  await seedFood({ name: 'Grilled Chicken', foodType: 'Non-Vegetarian' });
  await seedFood({ name: 'Paneer', brand: 'Chicken Farm Dairy' });
  await seedFood({ name: 'Oats' });

  const byName = await foods('?search=chicken');
  const veg = await foods('?foodType=Vegetarian');
  const nonVegChicken = await foods('?search=chicken&foodType=Non-Vegetarian');

  assert.equal(byName.body.data.pagination.total, 2);
  assert.deepEqual(veg.body.data.foods.map((f) => f.name), ['Oats', 'Paneer']);
  assert.deepEqual(nonVegChicken.body.data.foods.map((f) => f.name), ['Grilled Chicken']);
});

test('archived foods are never listed, even when asked for', async () => {
  await seedFood({ name: 'Live' });
  await seedFood({ name: 'Gone', status: 'archived' });

  const all = await foods();
  const asked = await foods('?status=archived');

  assert.deepEqual(all.body.data.foods.map((f) => f.name), ['Live']);
  assert.deepEqual(asked.body.data.foods.map((f) => f.name), ['Live']);
});

test('the page size is clamped to 25, and a bad query is a 400', async () => {
  await seedFood();

  assert.equal((await foods('?pageSize=5000')).body.data.pagination.pageSize, 25);
  assert.equal((await foods('?page=0')).status, 400);
  assert.equal((await foods('?foodType=Egg')).status, 400);
});

test('read-only: there is no write route, and reading changes nothing', async () => {
  const food = await seedFood();
  const before = await Food.find().lean();

  await foods();
  assert.equal((await server.request('POST', '/api/foods', { token: memberToken, body: { name: 'x' } })).status, 404);
  assert.equal((await server.request('DELETE', `/api/foods/${food._id}`, { token: memberToken })).status, 404);

  assert.deepEqual(await Food.find().lean(), before);
});

// --- Sorting: ?sortBy=calories|fat|carbs|protein&sortOrder=asc|desc ---------

const names = (res) => res.body.data.foods.map((f) => f.name);

test('each nutrient sorts numerically both ways, decimals included', async () => {
  // Values chosen so a text sort would differ: 9 < 10 < 100, 2.5 < 2.75 < 12.
  await seedFood({ name: 'A', calories: 100, fat: 2.75, carbs: 9, protein: 12 });
  await seedFood({ name: 'B', calories: 9, fat: 12, carbs: 100, protein: 2.5 });
  await seedFood({ name: 'C', calories: 10, fat: 2.5, carbs: 10.5, protein: 100 });

  const expected = {
    calories: ['B', 'C', 'A'],
    fat: ['C', 'A', 'B'],
    carbs: ['A', 'C', 'B'],
    protein: ['B', 'A', 'C'],
  };
  for (const [field, asc] of Object.entries(expected)) {
    assert.deepEqual(names(await foods(`?sortBy=${field}&sortOrder=asc`)), asc, `${field} asc`);
    assert.deepEqual(names(await foods(`?sortBy=${field}&sortOrder=desc`)), [...asc].reverse(), `${field} desc`);
  }
  // sortBy alone is ascending.
  assert.deepEqual(names(await foods('?sortBy=calories')), expected.calories);
});

test('sorted before paging: pages run on with no duplicates, equal values stable', async () => {
  // 60 foods, protein in 5 groups of equal values.
  await seedFoods(60, (i) => ({ protein: i % 5 }));

  const seen = [];
  const proteins = [];
  for (let page = 1; page <= 3; page += 1) {
    const res = await foods(`?sortBy=protein&sortOrder=desc&page=${page}`);
    assert.equal(res.body.data.pagination.total, 60);
    seen.push(...res.body.data.foods.map((f) => f.id));
    proteins.push(...res.body.data.foods.map((f) => f.protein));
  }
  assert.equal(seen.length, 60);
  assert.equal(new Set(seen).size, 60, 'no food on two pages');
  assert.deepEqual(proteins, [...proteins].sort((a, b) => b - a), 'whole catalogue in order');

  // The same request twice gives the same order (the _id tie-break).
  const again = [];
  for (let page = 1; page <= 3; page += 1) {
    const res = await foods(`?sortBy=protein&sortOrder=desc&page=${page}`);
    again.push(...res.body.data.foods.map((f) => f.id));
  }
  assert.deepEqual(again, seen);
});

test('sorting keeps search, foodType and the active-only rule', async () => {
  await seedFood({ name: 'Chicken Breast', foodType: 'Non-Vegetarian', protein: 31 });
  await seedFood({ name: 'Chicken Curry', foodType: 'Non-Vegetarian', protein: 18 });
  await seedFood({ name: 'Chicken Soup Mix', protein: 5 });
  await seedFood({ name: 'Chicken Archived', foodType: 'Non-Vegetarian', protein: 99, status: 'archived' });
  await seedFood({ name: 'Paneer', protein: 21 });

  const res = await foods('?search=chicken&foodType=Non-Vegetarian&sortBy=protein&sortOrder=desc');

  assert.deepEqual(names(res), ['Chicken Breast', 'Chicken Curry']);
  assert.deepEqual(res.body.data.pagination, { page: 1, pageSize: 25, limit: 25, total: 2, totalPages: 1, hasMore: false });
});

test('no sort parameters: newest first', async () => {
  await seedFood({ name: 'Almonds', calories: 600 });
  await seedFood({ name: 'Zucchini', calories: 1 });

  assert.deepEqual(names(await foods()), ['Zucchini', 'Almonds']);
});

test('a bad sortBy or sortOrder is a 400', async () => {
  await seedFood();

  for (const qs of [
    '?sortBy=name', // a field members cannot sort by
    '?sortBy=legacyFoodId',
    '?sortBy=calories;drop',
    '?sortBy=calories&sortOrder=sideways',
    '?sortOrder=desc', // nothing to order
  ]) {
    const res = await foods(qs);
    assert.equal(res.status, 400, qs);
    assert.equal(res.body.success, false, qs);
  }
});
