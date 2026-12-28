import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';

import Announcement from '../../src/models/announcement.model.js';
import Banner from '../../src/models/banner.model.js';
import Faq from '../../src/models/faq.model.js';
import FreeDietPlan from '../../src/models/free-diet-plan.model.js';
import IntroVideo from '../../src/models/intro-video.model.js';
import Quote from '../../src/models/quote.model.js';
import User from '../../src/models/user.model.js';
import { resetRateLimits } from '../../src/middleware/rate-limit.middleware.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * The 25-per-page standard on the content lists: FAQs (public + admin),
 * quotes (admin page + one random public quote), banners (admin page + capped
 * public carousel), intro videos (member + admin), announcements (admin) and
 * free diet plans (admin). Every list: default 25, an oversized size clamped
 * to 25 (never a 400), search over the whole set before the page is cut, a
 * full walk with no duplicates and nothing missing, auth kept.
 */
let server;
let adminId;
let adminToken;
let memberToken;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const seedUser = (phone, roles) =>
  User.create({ phone: { raw: phone, normalized: phone }, profile: { name: `User ${phone}` }, roles, status: 'active' });
const get = (url, token = adminToken) => server.request('GET', url, { token });

const join = (url, page) => `${url}${url.includes('?') ? '&' : '?'}page=${page}`;

/**
 * Reads every page of [url] (under [key]) until hasMore is false: each page
 * at most 25, the ids in order, plus how long the walk took.
 */
const walk = async (url, key, token = adminToken) => {
  const ids = [];
  const started = performance.now();
  for (let page = 1; ; page += 1) {
    const res = await get(join(url, page), token);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const rows = res.body.data[key];
    const p = res.body.data.pagination;
    assert.ok(rows.length <= 25, `page ${page} has ${rows.length}`);
    assert.equal(p.pageSize, 25);
    assert.equal(p.page, page);
    ids.push(...rows.map((r) => r.id));
    if (!p.hasMore) {
      assert.equal(p.totalPages, Math.max(1, page));
      return { ids, ms: performance.now() - started, total: p.total };
    }
    assert.equal(rows.length, 25, 'every page but the last is full');
  }
};

const assertExactWalk = (ids, expected) => {
  assert.equal(new Set(ids).size, ids.length, 'no duplicates across pages');
  assert.deepEqual([...ids].sort(), [...expected].sort(), 'union is exactly the dataset');
};

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  // Banners are not in the shared clear; other files leave theirs behind.
  await Promise.all([clearTestDb(), Banner.deleteMany({})]);
  resetRateLimits();
  const admin = await seedUser('918100000000', ['user', 'admin']);
  adminId = admin._id;
  adminToken = tokenFor(admin);
  memberToken = tokenFor(await seedUser('918100000001', ['user', 'client']));
});

after(async () => {
  await server.close();
  await disconnectTestDb();
});

test('FAQs (public): 25 per page, oversized clamped, 1000-row walk exact, search finds a late match', async () => {
  const docs = await Faq.insertMany(
    Array.from({ length: 1000 }, (_, i) => ({ question: `Question ${i}?`, answer: i === 977 ? 'The needle answer' : `Answer ${i}` })),
  );
  const first = await server.request('GET', '/api/faqs');
  assert.equal(first.body.data.faqs.length, 25, 'default 25');
  assert.deepEqual(first.body.data.pagination, { page: 1, pageSize: 25, limit: 25, total: 1000, totalPages: 40, hasMore: true });
  assert.equal((await server.request('GET', '/api/faqs?pageSize=500')).body.data.faqs.length, 25, 'clamped');
  assert.equal((await server.request('GET', '/api/faqs?pageSize=500')).status, 200, 'never a 400');
  const second = (await server.request('GET', '/api/faqs?page=2')).body.data.faqs;
  assert.equal(second[0].question, 'Question 25?', 'page 2 starts right after page 1');

  const { ids, ms } = await walk('/api/faqs', 'faqs', null);
  assertExactWalk(ids, docs.map((d) => String(d._id)));
  console.log(`[measure] public FAQ walk: 1000 rows / 40 pages in ${ms.toFixed(1)} ms`);

  // Row 977 is on page 40 unsearched; the search runs over all of them first.
  const found = await server.request('GET', '/api/faqs?search=needle');
  assert.deepEqual(found.body.data.faqs.map((f) => f.question), ['Question 977?']);
  assert.equal(found.body.data.pagination.total, 1);
});

test('FAQs (admin): 25 per page, total is every match, admin only', async () => {
  await Faq.insertMany(Array.from({ length: 60 }, (_, i) => ({ question: `Q${i}?`, answer: `A${i}` })));
  const res = await get('/api/admin/faqs?pageSize=1000');
  assert.equal(res.body.data.faqs.length, 25);
  assert.equal(res.body.data.total, 60);
  assert.equal(res.body.data.pagination.hasMore, true);
  assert.equal((await get('/api/admin/faqs?page=3')).body.data.faqs.length, 10);
  assert.equal((await get('/api/admin/faqs', memberToken)).status, 403);
  assert.equal((await get('/api/admin/faqs', null)).status, 401);
});

test('quotes: admin pages of 25 with search over all; public is one random quote', async () => {
  const docs = await Quote.insertMany(Array.from({ length: 120 }, (_, i) => ({ text: i === 110 ? 'Find me late' : `Quote ${i}` })));
  const { ids, ms } = await walk('/api/admin/quotes', 'quotes');
  assertExactWalk(ids, docs.map((d) => String(d._id)));
  console.log(`[measure] admin quotes walk: 120 rows / 5 pages in ${ms.toFixed(1)} ms`);
  assert.equal((await get('/api/admin/quotes?pageSize=200')).body.data.quotes.length, 25);
  const found = (await get('/api/admin/quotes?search=find%20me')).body.data;
  assert.deepEqual(found.quotes.map((q) => q.text), ['Find me late']);
  assert.equal(found.total, 1);
  assert.equal((await get('/api/admin/quotes', memberToken)).status, 403);

  const pub = await server.request('GET', '/api/quotes');
  assert.equal(pub.body.data.quotes.length, 1, 'one quote, never the collection');
});

test('banners: admin pages of 25 (search before paging); the public carousel is capped at 25 in order', async () => {
  const docs = await Banner.insertMany(
    Array.from({ length: 60 }, (_, i) => ({
      name: i === 55 ? 'Late Diwali' : `Banner ${i}`,
      displayOrder: i + 1,
      destination: 'none',
      isAlwaysVisible: true,
      image: { url: `https://cdn.example/b${i}.jpg`, storageKey: null },
    })),
  );
  const { ids, ms } = await walk('/api/admin/banners', 'banners');
  assertExactWalk(ids, docs.map((d) => String(d._id)));
  console.log(`[measure] admin banners walk: 60 rows / 3 pages in ${ms.toFixed(1)} ms`);
  assert.equal((await get('/api/admin/banners?pageSize=1000')).status, 200);
  assert.deepEqual((await get('/api/admin/banners?search=diwali')).body.data.banners.map((b) => b.name), ['Late Diwali']);
  assert.equal((await get('/api/admin/banners?page=abc')).status, 400, 'malformed is still refused');
  assert.equal((await get('/api/admin/banners', memberToken)).status, 403);

  const live = (await server.request('GET', '/api/banners')).body.data.banners;
  assert.equal(live.length, 25, 'curated carousel capped at 25');
  assert.deepEqual(live.map((b) => b.id), docs.slice(0, 25).map((d) => String(d._id)), 'the first 25 in carousel order');
});

test('intro videos: member pages of 25 (signed in only, active with video only); admin pages of 25', async () => {
  const media = (i) => ({ url: `https://cdn.example/v${i}.mp4`, storageKey: `v${i}` });
  const by = { createdBy: adminId, updatedBy: adminId };
  const docs = await IntroVideo.insertMany(
    Array.from({ length: 110 }, (_, i) => ({ title: `Lesson ${i}`, description: 'd', position: (i % 7) + 1, status: 'active', video: media(i), ...by })),
  );
  await IntroVideo.insertMany([
    { title: 'Archived', description: 'd', position: 1, status: 'archived', video: media(900), ...by },
    { title: 'No video yet', description: 'd', position: 1, status: 'active', ...by },
  ]);
  const first = await get('/api/intro-videos?pageSize=999', memberToken);
  assert.equal(first.body.data.introVideos.length, 25);
  assert.deepEqual(first.body.data.pagination, { page: 1, pageSize: 25, limit: 25, total: 110, totalPages: 5, hasMore: true });
  // Many share a position: the _id tie-break keeps pages from overlapping.
  const { ids, ms } = await walk('/api/intro-videos', 'introVideos', memberToken);
  assertExactWalk(ids, docs.map((d) => String(d._id)));
  console.log(`[measure] member intro-videos walk: 110 rows / 5 pages in ${ms.toFixed(1)} ms`);
  assert.equal((await get('/api/intro-videos', null)).status, 401);
  assert.equal((await get('/api/intro-videos?page=abc', memberToken)).status, 400);

  const admin = await walk('/api/admin/intro-videos', 'introVideos');
  assert.equal(admin.ids.length, 111, 'admin sees the active ones, with or without video');
  assert.equal(new Set(admin.ids).size, 111);
  assert.equal((await get('/api/admin/intro-videos', memberToken)).status, 403);
});

test('announcements (admin): pages of 25, filters before paging, oversized clamped', async () => {
  const action = { type: 'dismiss', target: '' };
  const docs = await Announcement.insertMany(
    Array.from({ length: 105 }, (_, i) => ({
      name: i === 3 ? 'Needle promo' : `Draft ${i}`,
      type: 'feature',
      title: 't',
      message: 'm',
      primaryAction: action,
      secondaryAction: action,
    })),
  );
  const { ids, ms } = await walk('/api/admin/announcements', 'announcements');
  assertExactWalk(ids, docs.map((d) => String(d._id)));
  console.log(`[measure] admin announcements walk: 105 rows / 5 pages in ${ms.toFixed(1)} ms`);
  assert.equal((await get('/api/admin/announcements?pageSize=100')).body.data.announcements.length, 25);
  assert.deepEqual((await get('/api/admin/announcements?search=needle')).body.data.announcements.map((a) => a.name), ['Needle promo']);
  assert.equal((await get('/api/admin/announcements', memberToken)).status, 403);
});

test('free diet plans (admin): pages of 25 whatever is asked, a full walk exact', async () => {
  const docs = await FreeDietPlan.insertMany(
    Array.from({ length: 130 }, (_, i) => ({ dietType: i === 120 ? 'Vegan' : 'Veg', range: { from: 1000 + i * 10, to: 1009 + i * 10 } })),
  );
  const { ids, ms } = await walk('/api/admin/free-diet-plans?pageSize=5000', 'plans');
  assertExactWalk(ids, docs.map((d) => String(d._id)));
  console.log(`[measure] admin free-diet-plans walk: 130 rows / 6 pages in ${ms.toFixed(1)} ms`);
  const vegan = (await get('/api/admin/free-diet-plans?dietType=Vegan')).body.data;
  assert.equal(vegan.plans.length, 1);
  assert.equal(vegan.pagination.total, 1);
  assert.equal((await get('/api/admin/free-diet-plans', memberToken)).status, 403);
});
