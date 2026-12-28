import test, { before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';

import jwt from 'jsonwebtoken';

import env from '../../src/config/env.js';
import User from '../../src/models/user.model.js';
import Coach from '../../src/models/coach.model.js';
import Banner from '../../src/models/banner.model.js';
import { TalkVideo } from '../../src/models/talks.models.js';
import { setNow } from '../../src/utils/clock.js';
import { resetStorage } from '../../src/services/storage/index.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

const jpeg = (fill = 0x01) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, fill)]);

let server;
let uploadRoot;
let adminToken;
let memberToken;
let admin;
let coach;
let talk;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
let seq = 0;
const seedUser = (roles) => {
  seq += 1;
  const phone = `9170000${String(seq).padStart(5, '0')}`;
  return User.create({ phone: { raw: phone, normalized: phone }, profile: { name: `U${seq}` }, roles, status: 'active' });
};

const BASE = { name: 'Summer sale', startDate: '2026-12-01', endDate: '2026-12-31', displayOrder: 1, destination: 'results' };

const create = (body, token = adminToken) =>
  server.request('POST', '/api/admin/banners', { token: token ?? undefined, body: { ...BASE, ...body } });

const upload = (id, body, { token = adminToken, contentType = 'image/jpeg' } = {}) =>
  fetch(`${server.baseUrl}/api/admin/banners/${id}/image`, {
    method: 'PUT',
    headers: { 'Content-Type': contentType, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

const uploadMedia = (id, type, body, contentType) =>
  fetch(`${server.baseUrl}/api/admin/banners/${id}/media?type=${type}`, {
    method: 'PUT',
    headers: { 'Content-Type': contentType, Authorization: `Bearer ${adminToken}` },
    body,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

const gif = () => Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(64, 7)]);

/** A minimal MP4: an ftyp box, then moov > mvhd saying [seconds] long. */
const mp4 = (seconds) => {
  const box = (type, payload) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + payload.length);
    head.write(type, 4, 'ascii');
    return Buffer.concat([head, payload]);
  };
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12); // timescale
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16); // duration
  return Buffer.concat([box('ftyp', Buffer.from('isom\0\0\x02\0isomiso2')), box('moov', box('mvhd', mvhd))]);
};

/** A banner the app can show: created, then given an image. */
const live = async (body) => {
  const banner = (await create(body)).body.data.banner;
  assert.equal((await upload(banner.id, jpeg(seq++ % 250))).status, 200);
  return banner;
};

const publicIds = async () => (await server.request('GET', '/api/banners')).body.data.banners.map((b) => b.id);
const fileExists = async (url) =>
  fs.access(path.join(uploadRoot, url.split('/uploads/')[1])).then(() => true, () => false);

before(async () => {
  uploadRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ggf-banner-uploads-'));
  env.storage.localRoot = uploadRoot;
  resetStorage();
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await Promise.all([clearTestDb(), Banner.deleteMany({}), TalkVideo.deleteMany({})]);
  // 10:00 IST on 15 Dec 2026.
  setNow(new Date('2026-12-15T04:30:00.000Z'));
  admin = await seedUser(['user', 'admin']);
  adminToken = tokenFor(admin);
  memberToken = tokenFor(await seedUser(['user']));
  coach = await Coach.create({ userId: (await seedUser(['user', 'coach']))._id, profile: { level: 'LEVEL 1' } });
  talk = await TalkVideo.create({ youtubeVideoId: 'dQw4w9WgXcQ', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Talk', status: 'published' });
});

afterEach(() => setNow(null));

after(async () => {
  await server.close();
  await disconnectTestDb();
  await fs.rm(uploadRoot, { recursive: true, force: true });
});

test('admin creates, reads, updates and deletes a banner; audit fields are the admin', async () => {
  const res = await create({ destination: 'coachProfile', targetId: String(coach._id) });
  assert.equal(res.status, 201);
  const banner = res.body.data.banner;
  assert.deepEqual(
    { ...banner, id: undefined, createdAt: undefined, updatedAt: undefined },
    {
      id: undefined, name: 'Summer sale', imageUrl: null, mediaType: 'image', mediaDurationSeconds: null, isActive: true, isAlwaysVisible: false, isLive: false,
      startDate: '2026-12-01', endDate: '2026-12-31', displayOrder: 1,
      destination: 'coachProfile', targetId: String(coach._id),
      createdBy: String(admin._id), updatedBy: String(admin._id), createdAt: undefined, updatedAt: undefined,
    },
  );

  const got = await server.request('GET', `/api/admin/banners/${banner.id}`, { token: adminToken });
  assert.equal(got.body.data.banner.name, 'Summer sale');

  const patched = await server.request('PATCH', `/api/admin/banners/${banner.id}`, { token: adminToken, body: { name: 'Winter', isActive: false } });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.data.banner.name, 'Winter');
  assert.equal(patched.body.data.banner.isActive, false);
  assert.equal(patched.body.data.banner.targetId, String(coach._id), 'untouched fields are kept');

  const removed = await server.request('DELETE', `/api/admin/banners/${banner.id}`, { token: adminToken });
  assert.equal(removed.status, 200);
  assert.equal(await Banner.countDocuments(), 0);
  assert.equal((await server.request('DELETE', `/api/admin/banners/${banner.id}`, { token: adminToken })).status, 404);
});

test('only admins manage banners; anyone may read the live list', async () => {
  const banner = await live();
  for (const token of [memberToken, null]) {
    const expected = token ? 403 : 401;
    assert.equal((await create({}, token)).status, expected);
    assert.equal((await server.request('GET', '/api/admin/banners', { token: token ?? undefined })).status, expected);
    assert.equal((await server.request('PATCH', `/api/admin/banners/${banner.id}`, { token: token ?? undefined, body: { name: 'x' } })).status, expected);
    assert.equal((await server.request('DELETE', `/api/admin/banners/${banner.id}`, { token: token ?? undefined })).status, expected);
    assert.equal((await upload(banner.id, jpeg(), { token })).status, expected);
    assert.equal((await server.request('POST', `/api/admin/banners/${banner.id}/move`, { token: token ?? undefined, body: { position: 1 } })).status, expected);
  }
  const pub = await server.request('GET', '/api/banners');
  assert.equal(pub.status, 200);
  assert.deepEqual(Object.keys(pub.body.data.banners[0]).sort(), ['destination', 'durationSeconds', 'id', 'imageUrl', 'mediaType', 'mediaUrl', 'targetId']);
});

test('the public list holds only enabled banners with an image inside their days, in order', async () => {
  const second = await live({ name: 'b', displayOrder: 2 });
  const first = await live({ name: 'a', displayOrder: 1 });
  const lastDay = await live({ name: 'ends today', displayOrder: 3, startDate: '2026-12-01', endDate: '2026-12-15' });
  const firstDay = await live({ name: 'starts today', displayOrder: 4, startDate: '2026-12-15', endDate: '2026-12-20' });
  await live({ name: 'future', startDate: '2026-12-16', endDate: '2026-12-20' });
  await live({ name: 'expired', startDate: '2026-12-01', endDate: '2026-12-14' });
  await live({ name: 'off', isActive: false });
  await create({ name: 'no image' });

  assert.deepEqual(await publicIds(), [first.id, second.id, lastDay.id, firstDay.id]);

  // The last day lasts until midnight India time, not UTC.
  setNow(new Date('2026-12-15T18:29:59.000Z'));
  assert.ok((await publicIds()).includes(lastDay.id));
  setNow(new Date('2026-12-15T18:30:00.000Z'));
  assert.ok(!(await publicIds()).includes(lastDay.id));
  setNow(new Date('2026-12-15T04:30:00.000Z'));

  const list = (await server.request('GET', '/api/admin/banners?pageSize=100', { token: adminToken })).body.data;
  assert.equal(list.pagination.total, 8);
  assert.equal(list.banners.find((b) => b.name === 'future').isLive, false);
});

test('validation: dates, order, destination and the destination/target pair', async () => {
  const bad = [
    [{ name: '  ' }, /name/],
    [{ startDate: '2026-02-30' }, /startDate/],
    [{ endDate: 'tomorrow' }, /endDate/],
    [{ startDate: '2026-12-10', endDate: '2026-12-09' }, /endDate must be on or after startDate/],
    [{ displayOrder: 0 }, /displayOrder/],
    [{ displayOrder: 1.5 }, /displayOrder/],
    [{ destination: 'https://evil.example' }, /destination/],
    [{ destination: 'coachProfile' }, /targetId is required/],
    [{ destination: 'results', targetId: String(coach._id) }, /not used/],
    [{ destination: 'coachProfile', targetId: 'nope' }, /valid id/],
    [{ destination: 'coachProfile', targetId: String(talk._id) }, /active coach/],
    [{ destination: 'talks', targetId: String(coach._id) }, /published talk/],
    [{ imageUrl: 'x' }, /Unknown field/],
  ];
  for (const [body, message] of bad) {
    const res = await create(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.body.error.message, message, JSON.stringify(body));
  }
  await Coach.updateOne({ _id: coach._id }, { status: 'inactive' });
  assert.equal((await create({ destination: 'coachProfile', targetId: String(coach._id) })).status, 400);
  assert.equal((await create({ destination: 'talks', targetId: String(talk._id) })).status, 201);
  assert.equal(await Banner.countDocuments(), 1);
  await TalkVideo.updateOne({ _id: talk._id }, { status: 'unpublished' });
  assert.equal((await create({ destination: 'talks', targetId: String(talk._id) })).status, 400, 'an unpublished video is refused');
});

test('changing the destination drops the old target; a bad id or missing banner is refused', async () => {
  const banner = (await create({ destination: 'talks', targetId: String(talk._id) })).body.data.banner;
  const moved = await server.request('PATCH', `/api/admin/banners/${banner.id}`, { token: adminToken, body: { destination: 'store' } });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.data.banner.targetId, null);

  const noTarget = await server.request('PATCH', `/api/admin/banners/${banner.id}`, { token: adminToken, body: { destination: 'coachProfile' } });
  assert.equal(noTarget.status, 400);
  const late = await server.request('PATCH', `/api/admin/banners/${banner.id}`, { token: adminToken, body: { endDate: '2026-11-01' } });
  assert.match(late.body.error.message, /endDate must be on or after startDate/);

  assert.equal((await server.request('GET', '/api/admin/banners/not-an-id', { token: adminToken })).status, 404);
  assert.equal((await server.request('GET', `/api/admin/banners/${coach._id}`, { token: adminToken })).status, 404);
  assert.equal((await upload(String(coach._id), jpeg())).status, 404);
});

test('image upload: real images only, size limit, replacement removes the old file, delete removes the file', async () => {
  const banner = (await create({})).body.data.banner;
  const text = await upload(banner.id, Buffer.from('not an image at all'), { contentType: 'image/png' });
  assert.equal(text.status, 400);
  assert.equal(text.body.error.code, 'UNSUPPORTED_IMAGE_TYPE');
  const huge = await upload(banner.id, Buffer.concat([jpeg(), Buffer.alloc(env.storage.maxUploadBytes)]));
  assert.ok([400, 413].includes(huge.status), `oversized upload got ${huge.status}`);
  assert.equal((await Banner.findById(banner.id).lean()).image, null);

  const first = (await upload(banner.id, jpeg(0x01))).body.data.banner.imageUrl;
  assert.match(first, new RegExp(`/uploads/banners/${banner.id}/[0-9a-f]{32}\\.jpg$`));
  assert.equal(await fileExists(first), true);

  const second = (await upload(banner.id, jpeg(0x02))).body.data.banner.imageUrl;
  assert.notEqual(second, first);
  assert.equal(await fileExists(first), false);
  assert.equal(await fileExists(second), true);

  // A failed replacement keeps the saved image.
  await upload(banner.id, Buffer.from('broken'), { contentType: 'image/jpeg' });
  assert.equal((await Banner.findById(banner.id).lean()).image.url, second);

  await server.request('DELETE', `/api/admin/banners/${banner.id}`, { token: adminToken });
  assert.equal(await fileExists(second), false);
});

test('search, status filter and paging', async () => {
  await create({ name: 'Diwali Offer', displayOrder: 2 });
  await create({ name: 'diwali coach', displayOrder: 1, isActive: false });
  await create({ name: 'New Year', displayOrder: 3 });
  const get = async (qs) => (await server.request('GET', `/api/admin/banners?${qs}`, { token: adminToken })).body.data;

  assert.deepEqual((await get('search=DIWALI')).banners.map((b) => b.name), ['diwali coach', 'Diwali Offer']);
  assert.deepEqual((await get('status=inactive')).banners.map((b) => b.name), ['diwali coach']);
  assert.deepEqual((await get('status=active')).banners.map((b) => b.name), ['Diwali Offer', 'New Year']);
  assert.deepEqual((await get('search=.*')).banners, [], 'search text is never a pattern');
  // Every page is 25: pageSize=2 is ignored, so all 3 fit on page 1 and page 2 is empty.
  const page1 = await get('page=1&pageSize=2');
  assert.deepEqual(page1.banners.map((b) => b.name), ['diwali coach', 'Diwali Offer', 'New Year']);
  assert.deepEqual(page1.pagination, { page: 1, pageSize: 25, limit: 25, total: 3, totalPages: 1, hasMore: false });
  assert.deepEqual((await get('page=2')).banners, []);
  assert.equal((await server.request('GET', '/api/admin/banners?pageSize=1000', { token: adminToken })).status, 200, 'clamped, not refused');
  assert.equal((await server.request('GET', '/api/admin/banners?status=live', { token: adminToken })).status, 400);
});

test('drag to a position: up, down, past the end; orders stay 1..n with inactive and scheduled banners', async () => {
  const a = await live({ name: 'a', displayOrder: 5 });
  const b = await live({ name: 'b', displayOrder: 5 });
  const off = await live({ name: 'off', displayOrder: 7, isActive: false });
  const later = await live({ name: 'later', displayOrder: 8, startDate: '2026-12-20', endDate: '2026-12-30' });
  const c = await live({ name: 'c', displayOrder: 9 });
  const order = async () => (await Banner.find().sort({ displayOrder: 1 }).lean()).map((x) => [x.name, x.displayOrder]);
  const move = (id, position) => server.request('POST', `/api/admin/banners/${id}/move`, { token: adminToken, body: { position } });

  const up = await move(c.id, 1);
  assert.equal(up.status, 200);
  assert.equal(up.body.data.banner.displayOrder, 1);
  assert.deepEqual(await order(), [['c', 1], ['a', 2], ['b', 3], ['off', 4], ['later', 5]]);
  assert.deepEqual(await publicIds(), [c.id, a.id, b.id], 'the app gets the saved order, live banners only');

  await move(a.id, 4);
  assert.deepEqual(await order(), [['c', 1], ['b', 2], ['off', 3], ['a', 4], ['later', 5]]);
  assert.deepEqual(await publicIds(), [c.id, b.id, a.id]);

  await move(c.id, 99);
  assert.deepEqual(await order(), [['b', 1], ['off', 2], ['a', 3], ['later', 4], ['c', 5]], 'past the end means last');

  // The saved order is what a fresh admin list (refresh, relogin) shows.
  const list = (await server.request('GET', '/api/admin/banners?pageSize=100', { token: adminToken })).body.data.banners;
  assert.deepEqual(list.map((x) => [x.id, x.displayOrder]), [[b.id, 1], [off.id, 2], [a.id, 3], [later.id, 4], [c.id, 5]]);

  // Two moves at once: both land, orders stay unique and contiguous.
  await Promise.all([move(a.id, 1), move(later.id, 2)]);
  const after = await order();
  assert.deepEqual(after.map(([, n]) => n), [1, 2, 3, 4, 5]);
  assert.equal(new Set(after.map(([name]) => name)).size, 5);

  for (const bad of [0, -1, 1.5, '2', undefined]) assert.equal((await move(a.id, bad)).status, 400);
  assert.equal((await server.request('POST', `/api/admin/banners/${a.id}/move`, { token: adminToken, body: { direction: 'up' } })).status, 400);
  assert.equal((await move(String(coach._id), 1)).status, 404);
});

test('GIF and short video banners: real bytes only, 3-5 s video, any type can replace another', async () => {
  const banner = (await create({ name: 'promo' })).body.data.banner;
  const pub = async () => (await server.request('GET', '/api/banners')).body.data.banners.find((b) => b.id === banner.id);

  // A GIF keeps its bytes (and so its animation) and stays an image to old apps.
  const asGif = await uploadMedia(banner.id, 'gif', gif(), 'image/gif');
  assert.equal(asGif.status, 200);
  assert.equal(asGif.body.data.banner.mediaType, 'gif');
  const gifUrl = asGif.body.data.banner.imageUrl;
  assert.match(gifUrl, /\.gif$/);
  assert.deepEqual(await fs.readFile(path.join(uploadRoot, gifUrl.split('/uploads/')[1])), gif());
  assert.deepEqual(await pub(), {
    id: banner.id, imageUrl: gifUrl, mediaType: 'gif', mediaUrl: gifUrl, durationSeconds: null,
    destination: 'results', targetId: null,
  });

  // A 4 s video replaces it; the GIF file is removed.
  const asVideo = await uploadMedia(banner.id, 'video', mp4(4), 'video/mp4');
  assert.equal(asVideo.status, 200);
  assert.equal(asVideo.body.data.banner.mediaType, 'video');
  assert.equal(asVideo.body.data.banner.mediaDurationSeconds, 4);
  const videoUrl = asVideo.body.data.banner.imageUrl;
  assert.match(videoUrl, /\.mp4$/);
  assert.equal(await fileExists(gifUrl), false);
  const video = await pub();
  assert.equal(video.imageUrl, null, 'old app builds skip a video instead of showing a broken card');
  assert.equal(video.mediaUrl, videoUrl);
  assert.equal(video.durationSeconds, 4);

  // Refused, and the video stays: wrong length, no header, wrong bytes for the type, unknown type.
  for (const [type, body, contentType, message] of [
    ['video', mp4(2), 'video/mp4', /3 to 5 seconds long \(this one is 2\.0 s\)/],
    ['video', mp4(6), 'video/mp4', /3 to 5 seconds/],
    ['video', Buffer.concat([mp4(4).subarray(0, 24)]), 'video/mp4', /3 to 5 seconds/],
    ['video', gif(), 'video/mp4', /Only MP4/],
    ['gif', jpeg(), 'image/gif', /not a GIF/],
    ['gif', mp4(4), 'video/mp4', /not a GIF/],
    ['image', gif(), 'image/gif', /Unsupported image/],
    ['sticker', gif(), 'image/gif', /type must be one of image, gif, video/],
  ]) {
    const res = await uploadMedia(banner.id, type, body, contentType);
    assert.equal(res.status, 400, `${type} ${contentType}`);
    assert.match(res.body.error.message, message);
  }
  assert.equal((await pub()).mediaUrl, videoUrl);
  const bigGif = Buffer.concat([gif(), Buffer.alloc(8 * 1024 * 1024)]);
  assert.equal((await uploadMedia(banner.id, 'gif', bigGif, 'image/gif')).status, 400);

  // Back to a cropped image through the original endpoint: a plain image banner again.
  const asImage = await upload(banner.id, jpeg(9));
  assert.equal(asImage.body.data.banner.mediaType, 'image');
  assert.equal(asImage.body.data.banner.mediaDurationSeconds, null);
  assert.equal(await fileExists(videoUrl), false);
});

test('a banner saved before media types is an image banner', async () => {
  const banner = await live({ name: 'old' });
  await Banner.collection.updateOne({ _id: new mongoose.Types.ObjectId(banner.id) }, { $unset: { mediaType: '', mediaDurationSeconds: '' } });
  const [pub] = (await server.request('GET', '/api/banners')).body.data.banners;
  assert.equal(pub.mediaType, 'image');
  assert.equal(pub.imageUrl, pub.mediaUrl);
  const admin = (await server.request('GET', `/api/admin/banners/${banner.id}`, { token: adminToken })).body.data.banner;
  assert.equal(admin.mediaType, 'image');
});

test('always visible: shows whenever active, ignores dates, and refuses dates', async () => {
  const always = await live({ name: 'always', isAlwaysVisible: true, startDate: undefined, endDate: undefined, displayOrder: 2 });
  await live({ name: 'always but off', isAlwaysVisible: true, startDate: undefined, endDate: undefined, isActive: false });
  const ranged = await live({ name: 'in dates', displayOrder: 1 });
  await live({ name: 'out of dates', startDate: '2026-11-01', endDate: '2026-11-30' });
  assert.equal(always.isAlwaysVisible, true);
  assert.equal(always.startDate, null);
  assert.equal(always.endDate, null);
  assert.deepEqual(await publicIds(), [ranged.id, always.id]);

  // Years later the always-visible banner still shows; the ranged one is gone.
  setNow(new Date('2030-01-01T04:30:00.000Z'));
  assert.deepEqual(await publicIds(), [always.id]);
  setNow(new Date('2026-12-15T04:30:00.000Z'));

  const withDates = await create({ name: 'x', isAlwaysVisible: true });
  assert.equal(withDates.status, 400);
  assert.match(withDates.body.error.message, /always-visible banner has no startDate/);
  const nullDates = await create({ name: 'x', isAlwaysVisible: true, startDate: null, endDate: null });
  assert.equal(nullDates.status, 201);
  assert.equal((await create({ isAlwaysVisible: 'yes' })).status, 400);
});

test('date range: both dates required', async () => {
  for (const body of [{ startDate: undefined }, { endDate: undefined }, { startDate: null, endDate: null }, { isAlwaysVisible: false, endDate: null }]) {
    const res = await create(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.body.error.message, /required for a date-range banner/);
  }
});

test('a banner saved before isAlwaysVisible existed is a date range and keeps working', async () => {
  const banner = await live({ name: 'legacy' });
  await Banner.collection.updateOne({ _id: new Banner.base.Types.ObjectId(banner.id) }, { $unset: { isAlwaysVisible: '' } });
  assert.deepEqual(await publicIds(), [banner.id]);
  const read = (await server.request('GET', `/api/admin/banners/${banner.id}`, { token: adminToken })).body.data.banner;
  assert.equal(read.isAlwaysVisible, false);
  assert.equal(read.startDate, '2026-12-01');
  setNow(new Date('2027-01-01T04:30:00.000Z'));
  assert.deepEqual(await publicIds(), []);
});

test('editing switches modes: to always clears the dates, back to a range needs new dates', async () => {
  const banner = await live({ name: 'switch' });
  const patch = (body) => server.request('PATCH', `/api/admin/banners/${banner.id}`, { token: adminToken, body });

  const toAlways = await patch({ isAlwaysVisible: true });
  assert.equal(toAlways.status, 200);
  assert.deepEqual([toAlways.body.data.banner.startDate, toAlways.body.data.banner.endDate], [null, null]);
  const stored = await Banner.findById(banner.id).lean();
  assert.deepEqual([stored.isAlwaysVisible, stored.startDate, stored.endDate], [true, null, null]);

  assert.equal((await patch({ isAlwaysVisible: true, startDate: '2026-12-01' })).status, 400);
  const noDates = await patch({ isAlwaysVisible: false });
  assert.equal(noDates.status, 400);
  assert.match(noDates.body.error.message, /startDate is required/);
  assert.equal((await patch({ startDate: '2026-12-01' })).status, 400, 'no dates on an always banner');

  const back = await patch({ isAlwaysVisible: false, startDate: '2026-12-10', endDate: '2026-12-20' });
  assert.equal(back.status, 200);
  assert.equal(back.body.data.banner.isAlwaysVisible, false);
  assert.equal(back.body.data.banner.startDate, '2026-12-10');
  assert.equal((await patch({ endDate: '2026-12-01' })).status, 400, 'end before start');
});

test('GOGETFIT Talks: the screen needs no video; a specific video is kept through edits', async () => {
  const screen = await create({ destination: 'talks' });
  assert.equal(screen.status, 201);
  assert.equal(screen.body.data.banner.targetId, null);

  const video = (await create({ destination: 'talks', targetId: String(talk._id) })).body.data.banner;
  assert.equal(video.targetId, String(talk._id));
  await upload(video.id, jpeg(0x33));
  const renamed = await server.request('PATCH', `/api/admin/banners/${video.id}`, { token: adminToken, body: { name: 'Renamed' } });
  assert.equal(renamed.body.data.banner.targetId, String(talk._id), 'an edit that does not touch the destination keeps the video');
  assert.deepEqual((await server.request('GET', '/api/banners')).body.data.banners.map((b) => [b.destination, b.targetId]), [['talks', String(talk._id)]]);

  // Specific video -> Talks screen, and back.
  const toScreen = await server.request('PATCH', `/api/admin/banners/${video.id}`, { token: adminToken, body: { targetId: null } });
  assert.equal(toScreen.status, 200);
  assert.equal(toScreen.body.data.banner.targetId, null);
  const toVideo = await server.request('PATCH', `/api/admin/banners/${video.id}`, { token: adminToken, body: { targetId: String(talk._id) } });
  assert.equal(toVideo.body.data.banner.targetId, String(talk._id));
});
