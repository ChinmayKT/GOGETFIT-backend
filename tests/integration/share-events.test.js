import test, { before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';

import User from '../../src/models/user.model.js';
import ShareEvent from '../../src/models/share-event.model.js';
import { EnrolledClient } from '../../src/models/enrolled-client.model.js';
import { destinationOf } from '../../src/services/share-event.service.js';
import { setNow } from '../../src/utils/clock.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

let server;
let admin;
let member;
let client;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
let seq = 0;
const seedUser = (roles, name) => {
  seq += 1;
  const phone = `9184000${String(seq).padStart(5, '0')}`;
  return User.create({ phone: { raw: phone, normalized: phone }, profile: { name: name ?? `U${seq}` }, roles, status: 'active' });
};

const share = (user, body) => server.request('POST', '/api/shares', { token: user ? tokenFor(user) : undefined, body });
const get = (path, user = admin) => server.request('GET', `/api/admin/share-analytics${path}`, { token: tokenFor(user) });
const dataset = (user = admin) => get('', user);
const sum = (cube, keep = () => true) => cube.filter(keep).reduce((s, c) => s + c.n, 0);
const appSelected = (c) => c.outcome === 'shared' && c.destination !== 'copy';

const TALK = { contentType: 'talks', contentId: 't1', contentTitle: 'Sleep better', platform: 'android' };

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await Promise.all([clearTestDb(), ShareEvent.deleteMany({})]);
  // 23:30 IST on 15 Dec 2026 = 18:00 UTC.
  setNow(new Date('2026-12-15T18:00:00.000Z'));
  admin = await seedUser(['user', 'admin'], 'Admin');
  member = await seedUser(['user'], 'Asha');
  client = await seedUser(['user'], 'Ravi');
  await EnrolledClient.create({
    userId: client._id,
    planId: new mongoose.Types.ObjectId(),
    coachId: new mongoose.Types.ObjectId(),
    enrollDate: new Date('2026-11-01'),
    isDeleted: false,
  });
});

afterEach(() => setNow(null));

after(async () => {
  await server.close();
  await disconnectTestDb();
});

test('destinations group native results from both platforms; copy is its own', () => {
  assert.equal(destinationOf('com.whatsapp/com.whatsapp.contact.ui.picker.ContactPicker'), 'whatsapp');
  assert.equal(destinationOf('com.whatsapp.w4b/x'), 'whatsapp');
  assert.equal(destinationOf('net.whatsapp.WhatsApp.ShareExtension'), 'whatsapp');
  assert.equal(destinationOf('com.instagram.android/x'), 'instagram');
  assert.equal(destinationOf('com.burbn.instagram.shareextension'), 'instagram');
  assert.equal(destinationOf('com.facebook.katana/x'), 'facebook');
  assert.equal(destinationOf('com.apple.UIKit.activity.CopyToPasteboard'), 'copy');
  assert.equal(destinationOf('com.google.android.gm/com.google.android.gm.ComposeActivityGmailExternal'), 'other');
  assert.equal(destinationOf(null), 'other');
});

test('a member records taps; the summary aggregates them per day, with members and content ranked', async () => {
  assert.equal((await share(member, { ...TALK, outcome: 'shared', target: 'com.whatsapp/x' })).status, 201);
  assert.equal((await share(member, { ...TALK, outcome: 'cancelled', target: 'ignored' })).status, 201);
  assert.equal(
    (await share(client, { contentType: 'bodyReport', platform: 'ios', outcome: 'shared', target: 'com.apple.UIKit.activity.CopyToPasteboard' })).status,
    201,
  );
  assert.equal((await share(client, { contentType: 'calculator', contentId: 'bmi', contentTitle: 'BMI Calculator', platform: 'ios', outcome: 'notOpened' })).status, 201);
  await User.updateOne({ _id: member._id }, { $set: { 'profile.profilePicture': 'https://cdn.example/uploads/asha.jpg' } });

  const res = await dataset();
  assert.equal(res.status, 200);
  const d = res.body.data;
  assert.deepEqual([d.today, d.from, d.to, d.prevFrom, d.prevTo, d.granularity], ['2026-12-15', '2026-11-16', '2026-12-15', '2026-10-17', '2026-11-15', 'day']);
  assert.equal('events' in d, false, 'no raw taps leave the server');
  // The business (IST) day, not the UTC one; one cell per attribute combination.
  assert.deepEqual(
    d.cube.map((c) => [c.date, c.contentType, c.platform, c.userType, c.outcome, c.destination, c.n]),
    [
      ['2026-12-15', 'bodyReport', 'ios', 'client', 'shared', 'copy', 1],
      ['2026-12-15', 'calculator', 'ios', 'client', 'notOpened', null, 1],
      ['2026-12-15', 'talks', 'android', 'user', 'cancelled', null, 1],
      ['2026-12-15', 'talks', 'android', 'user', 'shared', 'whatsapp', 1],
    ],
  );
  // Copy is not an app selection: only Asha shared.
  assert.equal(d.current.sharers, 1);
  assert.deepEqual(d.current.segments, { repeat: 0, firstTime: 1 });
  assert.deepEqual(d.current.sharersByBucket, [{ key: '2026-12-15', n: 1 }]);
  assert.deepEqual(d.current.activity.low, { users: 1, shared: 1 });
  assert.deepEqual(d.current.typeStats, [{ type: 'talks', sharers: 1, shares: 1, top: { id: String(member._id), name: 'Asha', profilePicture: 'https://cdn.example/uploads/asha.jpg', shares: 1 } }]);
  assert.deepEqual(d.current.topUsers.map((u) => [u.name, u.type, u.shared, u.clicks, u.rank, u.topContentType]), [['Asha', 'user', 1, 2, 1, 'talks']]);
  assert.deepEqual(d.current.topContent.map((c) => [c.id, c.title, c.shared, c.uniqueSharers]), [['talks:t1', 'Sleep better', 1, 1]]);

  const users = (await get('/users')).body.data;
  assert.deepEqual(
    users.users.map((u) => [u.name, u.type, u.platform ?? null, u.clicks, u.opened, u.cancelled, u.shared, u.copied]),
    [
      ['Asha', 'user', null, 2, 2, 1, 1, 0],
      ['Ravi', 'client', null, 2, 1, 0, 0, 1],
    ],
  );
  const contents = (await get('/contents')).body.data.contents;
  assert.deepEqual(
    contents.map((c) => [c.id, c.type, c.title]).sort(),
    [
      ['bodyReport:bodyReport', 'bodyReport', 'bodyReport:bodyReport'],
      ['calculator:bmi', 'calculator', 'BMI Calculator'],
      ['talks:t1', 'talks', 'Sleep better'],
    ],
  );
  // A cancelled tap never names a destination, even if one was sent.
  assert.equal((await ShareEvent.findOne({ outcome: 'cancelled' })).target, null);
});

test('feed content is labelled by its Description; a feed post without one reads "Feed Post"', async () => {
  const feed = { contentType: 'feed', platform: 'android', outcome: 'cancelled' };
  assert.equal((await share(member, { ...feed, contentId: 'p1', contentTitle: 'My GOGETFIT Journey' })).status, 201);
  assert.equal((await share(member, { ...feed, contentId: 'p2' })).status, 201);
  const { contents } = (await get('/contents')).body.data;
  assert.deepEqual(
    contents.map((c) => [c.id, c.title]).sort(),
    [
      ['feed:p1', 'My GOGETFIT Journey'],
      ['feed:p2', 'Feed Post'],
    ],
  );
});

test('bad input is refused; members cannot read any of it; sign-in is required', async () => {
  assert.equal((await share(member, { ...TALK, outcome: 'delivered' })).status, 400);
  assert.equal((await share(member, { ...TALK, contentType: 'intake', outcome: 'shared' })).status, 400);
  assert.equal((await share(member, { ...TALK, platform: 'web', outcome: 'shared' })).status, 400);
  assert.equal((await share(member, { ...TALK, contentTitle: 'x'.repeat(121), outcome: 'shared' })).status, 400);
  assert.equal((await share(null, { ...TALK, outcome: 'shared' })).status, 401);
  for (const path of ['', '/users', '/contents', `/users/${member._id}`, '/contents/talks:t1']) {
    assert.equal((await get(path, member)).status, 403, path);
    assert.equal((await server.request('GET', `/api/admin/share-analytics${path}`)).status, 401, path);
  }
  assert.equal(await ShareEvent.countDocuments(), 0);
});

test('the period, its comparison period and the Trends months: first-ever share kept, filters applied, bounds checked', async () => {
  const at = (iso) => new Date(iso);
  const ev = (user, createdAt, outcome = 'shared', destination = 'whatsapp', extra = {}) => ({
    userId: user._id, contentType: 'talks', contentId: 't1', contentTitle: 'T', platform: 'android', userType: 'user', outcome, destination, createdAt, ...extra,
  });
  await ShareEvent.insertMany([
    ev(member, at('2024-01-10T06:00:00.000Z')), // Asha's first-ever share, long before the period
    ev(member, at('2026-06-20T06:00:00.000Z'), 'cancelled', null), // a Trends month (June), before the comparison period
    ev(member, at('2026-11-01T06:00:00.000Z'), 'shared', 'instagram', { platform: 'ios' }), // comparison period
    ev(member, at('2026-12-01T06:00:00.000Z')),
    ev(client, at('2026-12-10T06:00:00.000Z'), 'shared', 'copy'), // a copy is not an app selection
  ]);

  const d = (await dataset()).body.data;
  assert.deepEqual([d.firstDay, d.cubeFrom], ['2024-01-10', '2026-06-01']);
  assert.deepEqual([...new Set(d.cube.map((c) => c.date))], ['2026-06-20', '2026-11-01', '2026-12-01', '2026-12-10']);
  assert.deepEqual([d.current.sharers, d.previous.sharers, d.current.uniqueContent, d.previous.uniqueContent], [1, 1, 1, 1]);
  assert.deepEqual(d.current.segments, { repeat: 1, firstTime: 0 }, 'Asha shared before the period');

  const ios = (await get('?platform=ios')).body.data;
  assert.deepEqual([ios.current.sharers, ios.previous.sharers, sum(ios.cube, appSelected)], [0, 1, 1]);
  assert.equal((await get('?contentType=feed')).body.data.cube.length, 0);

  const narrow = (await get('?from=2026-12-01&to=2026-12-05')).body.data;
  assert.equal(sum(narrow.cube, (c) => c.date >= '2026-12-01' && c.date <= '2026-12-05'), 1);
  assert.deepEqual((await get('/users?from=2026-12-01&to=2026-12-05')).body.data.users.map((u) => u.name), ['Asha'], 'only members in the period');

  // 300 days: weekly buckets keyed by their first day; month buckets past 200 days.
  const weekly = (await get('?from=2026-10-01&to=2026-12-15')).body.data;
  assert.equal(weekly.granularity, 'week');
  assert.deepEqual(weekly.current.sharersByBucket, [{ key: '2026-10-29', n: 1 }, { key: '2026-11-26', n: 1 }]);
  const monthly = (await get('?from=2026-01-01&to=2026-12-15')).body.data;
  assert.equal(monthly.granularity, 'month');
  assert.deepEqual(monthly.current.sharersByBucket, [{ key: '2026-11', n: 1 }, { key: '2026-12', n: 1 }]);

  for (const qs of ['?from=2026-13-01', '?from=2026-12-10&to=2026-12-01', '?from=2020-01-01&to=2026-12-15', '?to=yesterday', '?platform=web', '?contentType=intake']) {
    assert.equal((await get(qs)).status, 400, qs);
  }
  for (const qs of ['/users?sort=password', '/users?dir=sideways', '/users?activity=extreme', '/contents?sort=userId']) {
    assert.equal((await get(qs)).status, 400, qs);
  }
  assert.equal((await get('/contents/intake:1')).status, 400);
  assert.equal((await get('/users/not-an-id')).status, 400);
  assert.equal((await get(`/users/${new mongoose.Types.ObjectId()}`)).status, 404);
});

test('content and member detail: funnel cells, top sharers, history 25 per page newest first', async () => {
  const base = new Date('2026-12-10T06:00:00.000Z').getTime();
  const rows = [];
  for (let i = 0; i < 30; i += 1) {
    rows.push({ userId: member._id, contentType: 'talks', contentId: 't1', contentTitle: 'Sleep better', platform: i % 2 ? 'ios' : 'android', userType: 'user', outcome: i % 3 ? 'shared' : 'cancelled', destination: i % 3 ? 'whatsapp' : null, createdAt: new Date(base + i * 60_000) });
  }
  rows.push({ userId: client._id, contentType: 'talks', contentId: 't1', contentTitle: 'Sleep better', platform: 'android', userType: 'client', outcome: 'shared', destination: 'facebook', createdAt: new Date(base) });
  await ShareEvent.insertMany(rows);

  const c = (await get('/contents/talks:t1')).body.data;
  assert.deepEqual([c.content.title, c.uniqueSharers, sum(c.cube)], ['Sleep better', 2, 31]);
  assert.deepEqual(c.topSharers.map((u) => [u.name, u.shared]), [['Asha', 20], ['Ravi', 1]]);
  assert.equal((await get('/contents/talks:t1?contentType=feed')).body.data.cube.length, 0);

  const p1 = (await get(`/users/${member._id}`)).body.data;
  assert.deepEqual([p1.user.name, p1.user.type, p1.user.platform, p1.topContentType], ['Asha', 'user', 'ios', 'talks']);
  assert.deepEqual([p1.history.length, p1.pagination.total, p1.pagination.hasMore], [25, 30, true]);
  const p2 = (await get(`/users/${member._id}?page=2&pageSize=500`)).body.data;
  assert.equal(p2.history.length, 5);
  const all = [...p1.history, ...p2.history];
  assert.equal(new Set(all.map((h) => h.id)).size, 30);
  assert.deepEqual(all.map((h) => h.at), [...all.map((h) => h.at)].sort().reverse(), 'newest first');
});

test('ranking lists: 25 per page (oversized clamped), search and filters before paging, rank fixed, a 1000-member walk is exact', async () => {
  const N = 1000;
  const users = await User.insertMany(
    Array.from({ length: N }, (_, i) => ({ phone: { raw: `9185${String(i).padStart(6, '0')}`, normalized: `9185${String(i).padStart(6, '0')}` }, profile: { name: `Member ${String(i).padStart(4, '0')}` }, roles: ['user'], status: 'active' })),
  );
  const at = new Date('2026-12-12T06:00:00.000Z');
  // Member i makes (i % 12) app selections and one cancel; content c<i % 60>.
  const taps = [];
  users.forEach((u, i) => {
    taps.push({ userId: u._id, contentType: 'feed', contentId: `c${i % 60}`, contentTitle: `Post ${i % 60}`, platform: i % 2 ? 'ios' : 'android', userType: 'user', outcome: 'cancelled', destination: null, createdAt: at });
    for (let k = 0; k < i % 12; k += 1) taps.push({ userId: u._id, contentType: 'feed', contentId: `c${i % 60}`, contentTitle: `Post ${i % 60}`, platform: i % 2 ? 'ios' : 'android', userType: 'user', outcome: 'shared', destination: 'whatsapp', createdAt: at });
  });
  await ShareEvent.insertMany(taps);

  const first = (await get('/users')).body.data;
  assert.deepEqual([first.users.length, first.pagination.pageSize, first.pagination.total, first.pagination.totalPages, first.pagination.hasMore], [25, 25, N, 40, true]);
  assert.equal((await get('/users?pageSize=1000')).body.data.users.length, 25, 'oversized size clamped to 25');

  const t0 = performance.now();
  const seen = [];
  let page = 1;
  for (;;) {
    const res = (await get(`/users?page=${page}`)).body.data;
    assert.ok(res.users.length <= 25);
    seen.push(...res.users);
    if (!res.pagination.hasMore) break;
    page += 1;
  }
  const ms = performance.now() - t0;
  console.log(`share-analytics users walk: ${N} members, ${page} pages in ${ms.toFixed(0)} ms (${(ms / page).toFixed(1)} ms/page)`);
  assert.equal(page, 40);
  assert.equal(new Set(seen.map((u) => u.id)).size, N, 'no duplicates, none missing');
  assert.deepEqual(seen.map((u) => u.rank), Array.from({ length: N }, (_, i) => i + 1));
  for (let i = 1; i < N; i += 1) assert.ok(seen[i - 1].shared > seen[i].shared || (seen[i - 1].shared === seen[i].shared && seen[i - 1].clicks >= seen[i].clicks));

  // Search runs over every member before paging: the last-ranked one is found on page 1, keeping its rank.
  const last = seen.at(-1);
  const found = (await get(`/users?search=${encodeURIComponent(last.name)}`)).body.data;
  assert.deepEqual(found.users.map((u) => [u.id, u.rank]), [[last.id, N]]);
  // Name sort runs over every member too.
  const byName = (await get('/users?sort=name&dir=asc&page=40')).body.data.users;
  assert.equal(byName.at(-1).name, 'Member 0999');
  // Activity filter: members with 10+ app selections (i % 12 in 10..11).
  const high = (await get('/users?activity=high')).body.data;
  assert.equal(high.pagination.total, users.filter((_, i) => i % 12 >= 10).length);
  // Platform filter applies before paging.
  assert.equal((await get('/users?platform=ios')).body.data.pagination.total, N / 2);

  const contents = [];
  for (let p = 1; ; p += 1) {
    const res = (await get(`/contents?page=${p}&pageSize=100`)).body.data;
    assert.ok(res.contents.length <= 25);
    contents.push(...res.contents);
    if (!res.pagination.hasMore) break;
  }
  assert.equal(new Set(contents.map((c) => c.id)).size, 60);
  assert.equal(contents.reduce((s, c) => s + c.clicks, 0), taps.length);
  const lastContent = contents.at(-1);
  // The last-ranked item (page 3) is found from page 1 by search.
  assert.ok((await get(`/contents?search=${encodeURIComponent(lastContent.title)}`)).body.data.contents.some((c) => c.id === lastContent.id));

  const t1 = performance.now();
  const summary = (await dataset()).body.data;
  console.log(`share-analytics summary over ${taps.length} taps: ${(performance.now() - t1).toFixed(0)} ms, ${summary.cube.length} cube cells`);
  assert.equal(sum(summary.cube), taps.length);
  assert.equal(summary.current.sharers, users.filter((_, i) => i % 12 > 0).length);
  assert.equal(summary.current.topUsers.length, 10);
  assert.ok(summary.cube.length <= 4, 'cells grow with attribute combinations, not taps');
});
