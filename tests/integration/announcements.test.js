import test, { before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import env from '../../src/config/env.js';
import AuthSession from '../../src/models/auth-session.model.js';
import Coach from '../../src/models/coach.model.js';
import User from '../../src/models/user.model.js';
import { TalkVideo } from '../../src/models/talks.models.js';
import { Announcement, AnnouncementEvent, AnnouncementUserState } from '../../src/models/announcement.model.js';
import { resetRateLimits } from '../../src/middleware/rate-limit.middleware.js';
import { resetActivityGuard } from '../../src/services/app-activity.service.js';
import { openSession } from '../../src/services/auth-session.service.js';
import { resetStorage } from '../../src/services/storage/index.js';
import { setNow } from '../../src/utils/clock.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

// 10:00 IST on 15 Dec 2026.
const NOW = new Date('2026-12-15T04:30:00.000Z');
const H = 60 * 60 * 1000;
const D = 24 * H;
const at = (ms) => new Date(NOW.getTime() + ms).toISOString();

let server;
let uploadRoot;
let admin;
let adminToken;
let memberToken;
let coach;
let talk;
let seq = 0;

const legacyToken = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const seedUser = (roles = ['user']) => {
  seq += 1;
  const phone = `9171000${String(seq).padStart(5, '0')}`;
  return User.create({ phone: { raw: phone, normalized: phone }, profile: { name: `U${seq}` }, roles, status: 'active' });
};
/** A member signed in on the app, with the platform named at login. */
const appMember = async (platform = 'android') => {
  const user = await seedUser();
  const { token } = await openSession(user, { kind: 'app', platform });
  return { user, token };
};

const BODY = {
  name: 'Winter feature',
  type: 'feature',
  badgeLabel: 'New',
  badgeColor: 'green',
  title: 'Hello',
  message: 'World',
  buttonLayout: 'one',
  primaryText: 'OK',
  primaryAction: { type: 'dismiss', target: '' },
  secondaryText: '',
  secondaryAction: { type: 'dismiss', target: '' },
  audience: 'all',
  frequency: 'oncePerUser',
  startsAt: at(-H),
  endsAt: at(10 * D),
  timezone: 'Asia/Kolkata',
  priority: 'normal',
  state: 'published',
};
const IOS = 'https://apps.apple.com/in/app/gogetfit/id123';
const PLAY = 'https://play.google.com/store/apps/details?id=com.gogetfit';

const req = (method, url, opts = {}) => server.request(method, url, { token: adminToken, ...opts });
const create = (body = {}, token = adminToken) => server.request('POST', '/api/admin/announcements', { token, body: { ...BODY, ...body } });
const created = async (body) => {
  const res = await create(body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data.announcement;
};
const active = (token, { sessionId, headers } = {}) =>
  server.request('GET', `/api/announcements/active${sessionId ? `?sessionId=${sessionId}` : ''}`, { token, headers });
const activeIds = async (token, opts) => {
  const res = await active(token, opts);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data.announcements.map((a) => a.id);
};
const event = (token, id, type, { sessionId = randomUUID(), eventId = randomUUID(), headers } = {}) =>
  server.request('POST', `/api/announcements/${id}/events`, { token, headers, body: { eventId, type, sessionId } });

const png = (size = 64) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size, 3)]);
const upload = (id, body, contentType = 'image/png') =>
  fetch(`${server.baseUrl}/api/admin/announcements/${id}/image`, {
    method: 'PUT',
    headers: { 'Content-Type': contentType, Authorization: `Bearer ${adminToken}` },
    body,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const fileExists = (url) => fs.access(path.join(uploadRoot, url.split('/uploads/')[1])).then(() => true, () => false);

before(async () => {
  uploadRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ggf-announcement-uploads-'));
  env.storage.localRoot = uploadRoot;
  resetStorage();
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await Promise.all([clearTestDb(), AuthSession.deleteMany({}), TalkVideo.deleteMany({})]);
  resetRateLimits();
  resetActivityGuard();
  setNow(NOW);
  admin = await seedUser(['user', 'admin']);
  adminToken = legacyToken(admin);
  ({ token: memberToken } = await appMember('android'));
  coach = await Coach.create({ userId: (await seedUser(['user', 'coach']))._id, profile: { level: 'LEVEL 1' } });
  talk = await TalkVideo.create({ youtubeVideoId: 'dQw4w9WgXcQ', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Talk', status: 'published' });
});

afterEach(() => setNow(null));

after(async () => {
  await server.close();
  await disconnectTestDb();
  await fs.rm(uploadRoot, { recursive: true, force: true });
});

// --- admin CRUD ------------------------------------------------------------------------

test('admin creates, reads, patches (revision++) and deletes; full JSON shape and audit fields', async () => {
  const a = await created({ state: 'draft' });
  assert.deepEqual(Object.keys(a).sort(), [
    'audience', 'badgeColor', 'badgeLabel', 'buttonLayout', 'clicks', 'createdAt', 'createdBy', 'endsAt', 'frequency', 'id',
    'imageUrl', 'impressions', 'localWindow', 'message', 'name', 'primaryAction', 'primaryText', 'priority', 'publishedAt', 'revision',
    'scheduleMode', 'secondaryAction', 'secondaryText', 'seen', 'startsAt', 'state', 'status', 'timezone', 'title', 'type', 'updatedAt', 'updatedBy',
  ]);
  assert.equal(a.status, 'draft');
  assert.equal(a.revision, 1);
  assert.equal(a.publishedAt, null);
  assert.equal(a.createdBy, String(admin._id));
  assert.deepEqual(a.primaryAction, { type: 'dismiss', target: '', altTarget: '', targetId: null });
  assert.deepEqual([a.seen, a.impressions, a.clicks], [0, 0, 0]);

  const got = await req('GET', `/api/admin/announcements/${a.id}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.data.announcement.name, 'Winter feature');

  const patched = await req('PATCH', `/api/admin/announcements/${a.id}`, { body: { ...BODY, title: 'Changed', state: 'draft' } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.data.announcement.title, 'Changed');
  assert.equal(patched.body.data.announcement.revision, 2);

  const published = await req('PATCH', `/api/admin/announcements/${a.id}`, { body: { state: 'published' } });
  assert.equal(published.body.data.announcement.status, 'active');
  assert.equal(published.body.data.announcement.publishedAt, NOW.toISOString());
  assert.equal(published.body.data.announcement.revision, 3);

  // Live: cannot be deleted until paused.
  assert.equal((await req('DELETE', `/api/admin/announcements/${a.id}`)).status, 409);
  await req('POST', `/api/admin/announcements/${a.id}/pause`);
  assert.equal((await req('DELETE', `/api/admin/announcements/${a.id}`)).status, 200);
  assert.equal(await Announcement.countDocuments(), 0);
  assert.equal((await req('GET', `/api/admin/announcements/${a.id}`)).status, 404);
});

test('invalid or unknown ids are 404 ANNOUNCEMENT_NOT_FOUND everywhere', async () => {
  const missing = String(new mongoose.Types.ObjectId());
  for (const id of ['nope', missing]) {
    for (const [method, suffix] of [['GET', ''], ['PATCH', ''], ['DELETE', ''], ['POST', '/publish'], ['POST', '/pause'], ['POST', '/resume'], ['POST', '/duplicate'], ['GET', '/analytics'], ['DELETE', '/image']]) {
      const res = await req(method, `/api/admin/announcements/${id}${suffix}`, method === 'PATCH' ? { body: { title: 'x' } } : {});
      assert.equal(res.status, 404, `${method} ${id}${suffix}`);
      assert.equal(res.body.error?.code ?? res.body.code, 'ANNOUNCEMENT_NOT_FOUND');
    }
    assert.equal((await upload(id, png())).status, 404);
    assert.equal((await event(memberToken, id, 'impression')).status, 404);
  }
});

test('only admins: 401 without a token, 403 for a member', async () => {
  assert.equal((await server.request('GET', '/api/admin/announcements')).status, 401);
  assert.equal((await server.request('GET', '/api/admin/announcements', { token: memberToken })).status, 403);
  assert.equal((await create({}, memberToken)).status, 403);
  assert.equal((await server.request('GET', '/api/announcements/active')).status, 401);
});

// --- validation -----------------------------------------------------------------------------

test('a draft needs only a name; publishing needs everything', async () => {
  const draft = await server.request('POST', '/api/admin/announcements', { token: adminToken, body: { name: 'Just a name' } });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  assert.equal(draft.body.data.announcement.state, 'draft');

  // Unfinished action targets are fine on a draft...
  const offerDraft = await create({ type: 'offer', primaryAction: { type: 'offerScreen', target: '' }, state: 'draft', title: '' });
  assert.equal(offerDraft.status, 201);
  // ...but publishing it is not.
  const pub = await req('POST', `/api/admin/announcements/${offerDraft.body.data.announcement.id}/publish`);
  assert.equal(pub.status, 400);

  assert.equal((await create({ title: '' })).status, 400, 'publish without title');
  assert.equal((await create({ startsAt: null })).status, 400, 'publish without dates');
  assert.equal((await create({ buttonLayout: 'two', secondaryText: '' })).status, 400, 'two buttons need secondaryText');
  assert.equal((await server.request('POST', '/api/admin/announcements', { token: adminToken, body: { title: 'x' } })).status, 400, 'no name');
});

test('action matrix, URLs, hosts, dates, offer+critical, unknown fields are refused (drafts too where the contract says)', async () => {
  const bad = [
    [{ type: 'update', primaryAction: { type: 'dismiss' }, state: 'draft' }, 'update needs storeByPlatform'],
    [{ type: 'maintenance', primaryAction: { type: 'appScreen', target: 'results' }, state: 'draft' }, 'maintenance primary'],
    [{ type: 'feature', buttonLayout: 'two', secondaryText: 'Later', secondaryAction: { type: 'none' } }, 'feature secondary none'],
    [{ type: 'offer', primaryAction: { type: 'website', target: 'http://gogetfit.in' }, state: 'draft' }, 'http URL on a draft'],
    [{ type: 'offer', primaryAction: { type: 'website', target: 'not a url' }, state: 'draft' }, 'invalid URL'],
    [{ type: 'offer', primaryAction: { type: 'offerScreen', target: 'everything' }, state: 'draft' }, 'unknown offer screen'],
    [{ type: 'update', primaryAction: { type: 'storeByPlatform', target: 'https://evil.com/app', altTarget: PLAY } }, 'wrong App Store host'],
    [{ type: 'update', primaryAction: { type: 'storeByPlatform', target: IOS, altTarget: 'https://play.google.com/books' } }, 'wrong Play path'],
    [{ type: 'update', primaryAction: { type: 'storeByPlatform', target: IOS, altTarget: '' } }, 'audience all needs both stores'],
    [{ startsAt: at(2 * D), endsAt: at(D), state: 'draft' }, 'end before start (draft)'],
    [{ startsAt: at(-3 * D), endsAt: at(-D) }, 'publishing an ended announcement'],
    [{ type: 'offer', priority: 'critical', primaryAction: { type: 'offerScreen', target: 'allCoaches' }, state: 'draft' }, 'offer + critical'],
    [{ type: 'offer', primaryAction: { type: 'offerScreen', target: 'allPlans' }, state: 'draft' }, 'retired offer screen'],
    [{ type: 'offer', primaryAction: { type: 'offerScreen', target: 'coach' } }, 'Particular Coach without a coach'],
    [{ type: 'offer', primaryAction: { type: 'offerScreen', target: 'coach', targetId: String(new mongoose.Types.ObjectId()) } }, 'offer coach not found'],
    [{ type: 'offer', primaryAction: { type: 'offerScreen', target: 'allCoaches', targetId: String(new mongoose.Types.ObjectId()) }, state: 'draft' }, 'targetId on All Coaches'],
    [{ timezone: 'Asia/Tokyo' }, 'timezone list'],
    [{ title: 'x'.repeat(61) }, 'title length'],
    [{ imageUrl: 'https://x.y/z.png' }, 'unknown field'],
    [{ primaryAction: { type: 'appScreen', target: 'coachProfile' } }, 'coachProfile without a coach'],
    [{ primaryAction: { type: 'appScreen', target: 'coachProfile', targetId: String(new mongoose.Types.ObjectId()) } }, 'coach not found'],
    [{ primaryAction: { type: 'appScreen', target: 'results', targetId: String(talk._id) } }, 'targetId on results'],
    [{ startsAt: '2026-12-15' }, 'date without a time'],
  ];
  for (const [body, why] of bad) {
    const res = await create(body);
    assert.equal(res.status, 400, `${why}: ${JSON.stringify(res.body)}`);
  }
  assert.equal(await Announcement.countDocuments(), 0);

  // The good ones.
  assert.equal((await create({ primaryAction: { type: 'appScreen', target: 'coachProfile', targetId: String(coach._id) } })).status, 201);
  assert.equal((await create({ primaryAction: { type: 'appScreen', target: 'talks', targetId: String(talk._id) } })).status, 201);
  assert.equal((await create({ primaryAction: { type: 'appScreen', target: 'talks' } })).status, 201);
  assert.deepEqual((await created({ type: 'offer', primaryAction: { type: 'offerScreen', target: 'allCoaches' } })).primaryAction, { type: 'offerScreen', target: 'allCoaches', altTarget: '', targetId: null });
  assert.deepEqual((await created({ type: 'offer', primaryAction: { type: 'offerScreen', target: 'coach', targetId: String(coach._id) } })).primaryAction, { type: 'offerScreen', target: 'coach', altTarget: '', targetId: String(coach._id) });
  assert.equal((await create({ type: 'offer', primaryAction: { type: 'offerScreen', target: 'coach' }, state: 'draft' })).status, 201, 'a draft may wait for its coach');
  const ios = await created({ type: 'update', audience: 'ios', primaryAction: { type: 'storeByPlatform', target: IOS, altTarget: PLAY } });
  assert.equal(ios.primaryAction.altTarget, '', 'the unused store link is saved empty');
  await Coach.updateOne({ _id: coach._id }, { $set: { status: 'inactive' } });
  assert.equal((await create({ primaryAction: { type: 'appScreen', target: 'coachProfile', targetId: String(coach._id) } })).status, 400, 'inactive coach');
  assert.equal((await create({ type: 'offer', primaryAction: { type: 'offerScreen', target: 'coach', targetId: String(coach._id) } })).status, 400, 'inactive offer coach');
});

// --- list, status, summary ------------------------------------------------------------------

test('list: derived status filter, other filters, pagination, global summary, per-row stats', async () => {
  const draft = await created({ name: 'Draft one', state: 'draft', type: 'maintenance', primaryAction: { type: 'dismiss' }, startsAt: null, endsAt: null });
  const live = await created({ name: 'Live android', audience: 'android', priority: 'important' });
  const scheduled = await created({ name: 'Scheduled ios', audience: 'ios', startsAt: at(2 * D), endsAt: at(5 * D) });
  const paused = await created({ name: 'Paused', timezone: 'America/New_York' });
  await req('POST', `/api/admin/announcements/${paused.id}/pause`);
  const expired = await Announcement.create({
    ...BODY, name: 'Expired', startsAt: new Date(at(-5 * D)), endsAt: new Date(at(-D)),
    primaryAction: { type: 'dismiss' }, secondaryAction: { type: 'dismiss' },
  });

  const list = async (qs) => {
    const res = await req('GET', `/api/admin/announcements${qs}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data;
  };
  const names = (data) => data.announcements.map((a) => a.name);

  const all = await list('');
  assert.deepEqual(all.summary, { total: 5, draft: 1, scheduled: 1, active: 1, paused: 1, expired: 1 });
  assert.deepEqual(names(all), ['Expired', 'Paused', 'Scheduled ios', 'Live android', 'Draft one'], 'updatedAt desc');
  assert.equal(all.announcements.find((a) => a.id === String(expired._id)).status, 'expired');

  for (const [status, name] of [['draft', 'Draft one'], ['active', 'Live android'], ['scheduled', 'Scheduled ios'], ['paused', 'Paused'], ['expired', 'Expired']]) {
    const data = await list(`?status=${status}`);
    assert.deepEqual(names(data), [name], status);
    assert.equal(data.summary.total, 5, 'summary ignores filters');
  }
  assert.deepEqual(names(await list('?type=maintenance')), ['Draft one']);
  assert.deepEqual(names(await list('?priority=important')), ['Live android']);
  assert.deepEqual(names(await list('?audience=ios')), ['Scheduled ios']);
  assert.deepEqual(names(await list('?platform=android')), ['Expired', 'Paused', 'Live android', 'Draft one']);
  assert.deepEqual(names(await list('?platform=ios&status=scheduled')), ['Scheduled ios']);
  assert.deepEqual(names(await list('?search=sched')), ['Scheduled ios']);

  // date: the schedule as calendar days in each announcement's own timezone. Undated (the draft) never matches.
  assert.deepEqual(names(await list('?date=2026-12-15')), ['Paused', 'Live android']);
  assert.deepEqual(names(await list('?date=2026-12-17')), ['Paused', 'Scheduled ios', 'Live android']);
  assert.deepEqual(names(await list('?date=2026-12-12')), ['Expired']);
  assert.deepEqual(names(await list('?date=2026-12-15&platform=android')), ['Paused', 'Live android']);
  // Live starts 03:30 UTC on the 15th = 09:00 IST on the 15th; New York reads Paused's start as the 14th.
  assert.deepEqual(names(await list('?date=2026-12-14')), ['Expired', 'Paused']);

  // Every page is 25: a requested pageSize of 2 is ignored, not refused.
  const page = await list('?page=1&pageSize=2');
  assert.equal(names(page).length, 5);
  assert.deepEqual(page.pagination, { page: 1, pageSize: 25, limit: 25, total: 5, totalPages: 1, hasMore: false });
  assert.deepEqual(names(await list('?page=2')), []);
  assert.equal((await req('GET', '/api/admin/announcements?pageSize=500')).status, 200, 'oversized is clamped, not a 400');
  assert.equal((await req('GET', '/api/admin/announcements?page=abc')).status, 400);
  assert.equal((await req('GET', '/api/admin/announcements?status=live')).status, 400);
  assert.equal((await req('GET', '/api/admin/announcements?date=2026-13-01')).status, 400);

  // Per-row stats: seen = unique users with an impression; clicks = primary + secondary.
  const other = await appMember('android');
  await event(memberToken, live.id, 'impression');
  await event(memberToken, live.id, 'impression');
  await event(other.token, live.id, 'impression');
  await event(memberToken, live.id, 'primaryClick');
  assert.equal((await event(memberToken, live.id, 'dismiss')).status, 400, 'a dismissal is refused');
  const row = (await list('?status=active')).announcements[0];
  assert.deepEqual([row.seen, row.impressions, row.clicks], [2, 3, 1]);
  void draft;
  void scheduled;
});

// --- lifecycle ---------------------------------------------------------------------------------

test('publish / pause / resume are idempotent and validated', async () => {
  const a = await created({ state: 'draft' });
  const p1 = await req('POST', `/api/admin/announcements/${a.id}/publish`);
  assert.equal(p1.status, 200);
  assert.equal(p1.body.data.announcement.state, 'published');
  const p2 = await req('POST', `/api/admin/announcements/${a.id}/publish`);
  assert.deepEqual(p2.body.data.announcement, p1.body.data.announcement, 'publishing again changes nothing');

  const s1 = await req('POST', `/api/admin/announcements/${a.id}/pause`);
  assert.equal(s1.body.data.announcement.status, 'paused');
  const s2 = await req('POST', `/api/admin/announcements/${a.id}/pause`);
  assert.deepEqual(s2.body.data.announcement, s1.body.data.announcement);

  const r1 = await req('POST', `/api/admin/announcements/${a.id}/resume`);
  assert.equal(r1.body.data.announcement.status, 'active');
  assert.equal(r1.body.data.announcement.publishedAt, p1.body.data.announcement.publishedAt);
  assert.equal((await req('POST', `/api/admin/announcements/${a.id}/resume`)).status, 200);

  const d = await created({ state: 'draft' });
  assert.equal((await req('POST', `/api/admin/announcements/${d.id}/pause`)).status, 409);
  assert.equal((await req('POST', `/api/admin/announcements/${d.id}/resume`)).status, 409);

  // A paused announcement whose end has passed cannot be resumed.
  await req('POST', `/api/admin/announcements/${a.id}/pause`);
  setNow(new Date(NOW.getTime() + 11 * D));
  const late = await req('POST', `/api/admin/announcements/${a.id}/resume`);
  assert.equal(late.status, 400);
  assert.equal((await req('GET', `/api/admin/announcements/${a.id}`)).body.data.announcement.status, 'expired');
  // Editing an expired one's text is still allowed (dates untouched).
  assert.equal((await req('PATCH', `/api/admin/announcements/${a.id}`, { body: { title: 'Archive' } })).status, 200);
});

test('delete: 409 while scheduled or active; otherwise removes record, image and states, keeps events', async () => {
  const scheduled = await created({ startsAt: at(D), endsAt: at(2 * D) });
  const res = await req('DELETE', `/api/admin/announcements/${scheduled.id}`);
  assert.equal(res.status, 409);
  assert.equal(res.body.error?.code ?? res.body.code, 'ANNOUNCEMENT_LIVE');

  const a = await created({});
  await upload(a.id, png());
  await event(memberToken, a.id, 'impression');
  await req('POST', `/api/admin/announcements/${a.id}/pause`);
  const url = (await req('GET', `/api/admin/announcements/${a.id}`)).body.data.announcement.imageUrl;
  assert.equal(await fileExists(url), true);
  assert.equal((await req('DELETE', `/api/admin/announcements/${a.id}`)).status, 200);
  assert.equal(await AnnouncementUserState.countDocuments({ announcementId: a.id }), 0);
  assert.equal(await AnnouncementEvent.countDocuments({ announcementId: a.id }), 1, 'events are analytics history');
  assert.equal(await fileExists(url), false);
});

test('duplicate makes a draft copy with no stats; the shared image survives deleting either one', async () => {
  const a = await created({ name: 'x'.repeat(80) });
  await upload(a.id, png());
  await event(memberToken, a.id, 'impression');
  const dup = await req('POST', `/api/admin/announcements/${a.id}/duplicate`);
  assert.equal(dup.status, 201);
  const copy = dup.body.data.announcement;
  assert.equal(copy.name, `${'x'.repeat(73)} (Copy)`);
  assert.equal(copy.state, 'draft');
  assert.equal(copy.revision, 1);
  assert.deepEqual([copy.seen, copy.impressions, copy.clicks], [0, 0, 0]);
  assert.ok(copy.imageUrl);

  await req('DELETE', `/api/admin/announcements/${copy.id}`);
  assert.equal(await fileExists(copy.imageUrl), true, 'the original still uses it');
});

test('image upload: PNG accepted, wrong magic bytes and > 2 MB refused, removable', async () => {
  const a = await created({ state: 'draft' });
  const ok = await upload(a.id, png());
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const url = ok.body.data.announcement.imageUrl;
  assert.match(url, /\/uploads\/announcements\//);
  assert.equal(await fileExists(url), true);
  assert.equal(ok.body.data.announcement.revision, 2);

  const fake = await upload(a.id, Buffer.from('definitely not a png file at all'));
  assert.equal(fake.status, 400);
  assert.equal(fake.body.error?.code ?? fake.body.code, 'UNSUPPORTED_IMAGE_TYPE');
  const big = await upload(a.id, png(2 * 1024 * 1024 + 10));
  assert.equal(big.status, 400);
  assert.equal(big.body.error?.code ?? big.body.code, 'FILE_TOO_LARGE');

  const replaced = await upload(a.id, png(128));
  assert.equal(await fileExists(url), false, 'the replaced file is removed');
  const removed = await req('DELETE', `/api/admin/announcements/${a.id}/image`);
  assert.equal(removed.body.data.announcement.imageUrl, null);
  assert.equal(await fileExists(replaced.body.data.announcement.imageUrl), false);
});

// --- app: /active -------------------------------------------------------------------------------

test('active: audience by session platform, else the X-App-Platform header, else only "all"', async () => {
  const all = await created({ name: 'all' });
  const android = await created({ name: 'android', audience: 'android' });
  const ios = await created({ name: 'ios', audience: 'ios' });

  assert.deepEqual(new Set(await activeIds(memberToken)), new Set([all.id, android.id]));
  // The session's platform wins over a header.
  assert.deepEqual(new Set(await activeIds(memberToken, { headers: { 'X-App-Platform': 'ios' } })), new Set([all.id, android.id]));

  const legacy = legacyToken(await seedUser());
  assert.deepEqual(new Set(await activeIds(legacy, { headers: { 'X-App-Platform': 'ios' } })), new Set([all.id, ios.id]));
  assert.deepEqual(await activeIds(legacy), [all.id], 'unknown platform: only all');
  assert.deepEqual(await activeIds(legacy, { headers: { 'X-App-Platform': 'web' } }), [all.id]);
});

test('active: public JSON - no admin fields, own store link only, secondary null with one button, dismissible', async () => {
  const upd = await created({
    type: 'update', priority: 'critical', audience: 'all',
    primaryAction: { type: 'storeByPlatform', target: IOS, altTarget: PLAY },
  });
  const res = await active(memberToken);
  const [a] = res.body.data.announcements;
  assert.deepEqual(Object.keys(a).sort(), [
    'badgeColor', 'badgeLabel', 'buttonLayout', 'dismissible', 'endsAt', 'frequency', 'id', 'imageUrl', 'message',
    'primaryAction', 'primaryText', 'priority', 'revision', 'secondaryAction', 'secondaryText', 'title', 'type',
  ]);
  assert.equal(a.id, upd.id);
  assert.deepEqual(a.primaryAction, { type: 'storeByPlatform', target: PLAY, targetId: null, url: PLAY });
  assert.ok(!JSON.stringify(a).includes('apps.apple.com'), 'never the other platform\'s link');
  assert.equal(a.secondaryAction, null);
  assert.equal(a.dismissible, false);

  const legacy = legacyToken(await seedUser());
  const [i] = (await active(legacy, { headers: { 'X-App-Platform': 'ios' } })).body.data.announcements;
  assert.equal(i.primaryAction.url, IOS);
  assert.ok(!JSON.stringify(i).includes('play.google.com'));

  await req('POST', `/api/admin/announcements/${upd.id}/pause`);
  const two = await created({
    type: 'offer', buttonLayout: 'two', secondaryText: 'More',
    primaryAction: { type: 'offerScreen', target: 'coach', targetId: String(coach._id) }, secondaryAction: { type: 'website', target: 'https://gogetfit.in/offer' },
  });
  const [o] = (await active(memberToken)).body.data.announcements;
  assert.equal(o.id, two.id);
  assert.equal(o.dismissible, false, 'a normal-priority offer still needs a button tap');
  assert.deepEqual(o.primaryAction, { type: 'offerScreen', target: 'coach', targetId: String(coach._id), url: null });
  assert.deepEqual(o.secondaryAction, { type: 'website', target: 'https://gogetfit.in/offer', targetId: null, url: 'https://gogetfit.in/offer' });
});

test('active: draft, paused, future and expired are never returned; at most 3, critical > important > normal then latest start', async () => {
  await created({ name: 'draft', state: 'draft' });
  const paused = await created({ name: 'paused' });
  await req('POST', `/api/admin/announcements/${paused.id}/pause`);
  await created({ name: 'future', startsAt: at(H), endsAt: at(D) });
  await Announcement.create({ ...BODY, name: 'expired', startsAt: new Date(at(-D)), endsAt: new Date(at(-1)), primaryAction: { type: 'dismiss' }, secondaryAction: { type: 'dismiss' } });
  assert.deepEqual(await activeIds(memberToken), []);

  const n1 = await created({ name: 'n1', startsAt: at(-3 * H) });
  const n2 = await created({ name: 'n2', startsAt: at(-2 * H) });
  const imp = await created({ name: 'imp', priority: 'important', startsAt: at(-5 * H) });
  const crit = await created({ name: 'crit', priority: 'critical', startsAt: at(-6 * H) });
  assert.deepEqual(await activeIds(memberToken), [crit.id, imp.id, n2.id]);
  void n1;

  // The window edges: endsAt is exclusive.
  setNow(new Date(NOW.getTime() + 10 * D - H));
  assert.equal((await activeIds(memberToken)).length, 3);
  setNow(new Date(NOW.getTime() + 10 * D));
  assert.deepEqual(await activeIds(memberToken), []);
});

test('frequency: oncePerUser, everyOpen, untilAcknowledged; important keeps showing until acknowledged', async () => {
  const once = await created({ name: 'once', frequency: 'oncePerUser' });
  const every = await created({ name: 'every', frequency: 'everyOpen' });
  const until = await created({ name: 'until', frequency: 'untilAcknowledged' });
  const important = await created({ name: 'imp', frequency: 'oncePerUser', priority: 'important' });
  const ids = async () => new Set(await activeIds(memberToken));
  for (const a of [once, every, until, important]) assert.equal((await event(memberToken, a.id, 'impression')).status, 201);

  assert.deepEqual(await ids(), new Set([every.id, until.id, important.id]), 'oncePerUser gone after one impression');
  assert.equal((await event(memberToken, until.id, 'dismiss')).status, 400, 'a dismissal is refused');
  assert.ok((await ids()).has(until.id), 'only a button acknowledges');
  await event(memberToken, until.id, 'primaryClick');
  await event(memberToken, important.id, 'acknowledge');
  await event(memberToken, every.id, 'acknowledge');
  assert.deepEqual(await ids(), new Set([every.id]), 'normal everyOpen ignores ack');

  const state = await AnnouncementUserState.findOne({ announcementId: until.id }).lean();
  assert.ok(state.acknowledgedAt && state.firstSeenAt);
  assert.ok(!state.dismissedAt, 'nothing records a dismissal');
  assert.equal(state.impressions, 1);

  // Important everyOpen does respect the acknowledgement.
  const impEvery = await created({ name: 'impEvery', frequency: 'everyOpen', priority: 'critical' });
  await event(memberToken, impEvery.id, 'impression');
  assert.ok((await ids()).has(impEvery.id));
  await event(memberToken, impEvery.id, 'secondaryClick');
  assert.ok(!(await ids()).has(impEvery.id));
});

test('frequency: oncePerSession by sessionId', async () => {
  const a = await created({ frequency: 'oncePerSession' });
  const s1 = randomUUID();
  const s2 = randomUUID();
  assert.deepEqual(await activeIds(memberToken, { sessionId: s1 }), [a.id]);
  await event(memberToken, a.id, 'impression', { sessionId: s1 });
  assert.deepEqual(await activeIds(memberToken, { sessionId: s1 }), [], 'same session');
  assert.deepEqual(await activeIds(memberToken, { sessionId: s2 }), [a.id], 'new session (cold start)');
  assert.deepEqual(await activeIds(memberToken), [], 'no sessionId: shown once');
  assert.equal((await active(memberToken, { sessionId: 'not-a-uuid' })).status, 400);
});

test('frequency: oncePerDay turns over at midnight in the announcement timezone', async () => {
  const india = await created({ name: 'india', frequency: 'oncePerDay', timezone: 'Asia/Kolkata' });
  const ny = await created({ name: 'ny', frequency: 'oncePerDay', timezone: 'America/New_York' });
  // 04:30 UTC on the 15th: the 15th in India, 23:30 on the 14th in New York.
  await event(memberToken, india.id, 'impression');
  await event(memberToken, ny.id, 'impression');
  assert.deepEqual(await activeIds(memberToken), []);
  assert.equal((await AnnouncementUserState.findOne({ announcementId: ny.id }).lean()).lastSeenDay, '2026-12-14');
  assert.equal((await AnnouncementUserState.findOne({ announcementId: india.id }).lean()).lastSeenDay, '2026-12-15');

  // 23:59 IST on the 15th: still the same day in India; already the 15th in New York.
  setNow(new Date('2026-12-15T18:29:00.000Z'));
  assert.deepEqual(await activeIds(memberToken), [ny.id]);
  await event(memberToken, ny.id, 'impression');
  assert.deepEqual(await activeIds(memberToken), []);
  // 00:01 IST on the 16th: a new day in India, still the 15th in New York.
  setNow(new Date('2026-12-15T18:31:00.000Z'));
  assert.deepEqual(await activeIds(memberToken), [india.id]);
  // 00:01 in New York on the 16th.
  setNow(new Date('2026-12-16T05:01:00.000Z'));
  assert.deepEqual(new Set(await activeIds(memberToken)), new Set([india.id, ny.id]));
});

test('DEF-ANN-001: a button tap ends oncePerSession / oncePerDay for the current session / day only', async () => {
  const session = await created({ name: 'session', frequency: 'oncePerSession', timezone: 'Asia/Kolkata' });
  const day = await created({ name: 'day', frequency: 'oncePerDay', timezone: 'Asia/Kolkata' });
  const user = await created({ name: 'user', frequency: 'oncePerUser' });
  const s1 = randomUUID();
  const s2 = randomUUID();
  const s3 = randomUUID();
  const ids = async (sessionId) => new Set(await activeIds(memberToken, { sessionId }));

  // Session 1: everything shows; the member taps a button on each.
  assert.deepEqual(await ids(s1), new Set([session.id, day.id, user.id]));
  for (const a of [session, day, user]) {
    await event(memberToken, a.id, 'impression', { sessionId: s1 });
    assert.equal((await event(memberToken, a.id, 'primaryClick', { sessionId: s1 })).status, 201);
  }
  assert.deepEqual(await ids(s1), new Set(), 'nothing again in the same session');

  // Session 2, same day: oncePerSession is back; oncePerDay is not; oncePerUser never returns.
  assert.deepEqual(await ids(s2), new Set([session.id]));
  const state = await AnnouncementUserState.findOne({ announcementId: session.id }).lean();
  assert.ok(state.acknowledgedAt, 'the tap is still recorded as an acknowledgement (analytics)');

  // Next day in India (00:01 IST on the 16th), new session: oncePerDay is back too.
  setNow(new Date('2026-12-15T18:31:00.000Z'));
  assert.deepEqual(await ids(s3), new Set([session.id, day.id]));
  // Still the 15th at 23:59 IST: not yet.
  setNow(new Date('2026-12-15T18:29:00.000Z'));
  assert.deepEqual(await ids(s3), new Set([session.id]));
});

test('DEF-ANN-001: a tap without an impression uses up the session / day; a dismissal is refused and untilAcknowledged keeps showing', async () => {
  const session = await created({ name: 'session', frequency: 'oncePerSession' });
  const day = await created({ name: 'day', frequency: 'oncePerDay' });
  const until = await created({ name: 'until', frequency: 'untilAcknowledged' });
  const s1 = randomUUID();
  const s2 = randomUUID();
  const ids = async (sessionId) => new Set(await activeIds(memberToken, { sessionId }));

  // No impression recorded (e.g. lost offline): the tap alone still counts for this session / day.
  await event(memberToken, session.id, 'secondaryClick', { sessionId: s1 });
  await event(memberToken, day.id, 'secondaryClick', { sessionId: s1 });
  assert.equal((await event(memberToken, until.id, 'dismiss', { sessionId: s1 })).status, 400);
  assert.deepEqual(await ids(s1), new Set([until.id]), 'until-acknowledged keeps showing until a button is tapped');
  assert.deepEqual(await ids(s2), new Set([session.id, until.id]));
  const dayState = await AnnouncementUserState.findOne({ announcementId: day.id }).lean();
  assert.equal(dayState.lastSeenDay, '2026-12-15');
  assert.equal(dayState.impressions, 0);
  assert.ok(!dayState.firstSeenAt, 'a tap is not an impression (stats.seen untouched)');
  assert.equal((await Announcement.findById(day.id).lean()).stats.seen, 0);

  // A tap acknowledges until-acknowledged for good.
  await event(memberToken, until.id, 'primaryClick', { sessionId: s2 });
  assert.deepEqual(await ids(randomUUID()), new Set([session.id]));
});

// --- app: events -----------------------------------------------------------------------------

test('events are idempotent on (user, eventId), also under concurrency', async () => {
  const a = await created({ frequency: 'everyOpen' });
  const eventId = randomUUID();
  const first = await event(memberToken, a.id, 'impression', { eventId });
  assert.equal(first.status, 201);
  assert.deepEqual(first.body.data, { recorded: true });
  const again = await event(memberToken, a.id, 'impression', { eventId });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.data, { recorded: false });

  const burstId = randomUUID();
  const results = await Promise.all(Array.from({ length: 8 }, () => event(memberToken, a.id, 'impression', { eventId: burstId })));
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(results.filter((r) => r.status === 200 && r.body.data.recorded === false).length, 7);

  assert.equal(await AnnouncementEvent.countDocuments({ announcementId: a.id }), 2);
  const state = await AnnouncementUserState.findOne({ announcementId: a.id }).lean();
  assert.equal(state.impressions, 2);
  assert.equal(await AnnouncementUserState.countDocuments({ announcementId: a.id }), 1);

  // Different first events racing for the same new state row: one row, both counted.
  const b = await created({ frequency: 'everyOpen' });
  await Promise.all(Array.from({ length: 6 }, () => event(memberToken, b.id, 'impression')));
  const sb = await AnnouncementUserState.find({ announcementId: b.id }).lean();
  assert.equal(sb.length, 1);
  assert.equal(sb[0].impressions, 6);
});

test('DEF-ANN-005: a failure part-way through recording leaves nothing behind; the retry counts once', async () => {
  const a = await created({ frequency: 'everyOpen' });
  const eventId = randomUUID();
  const sessionId = randomUUID();
  // Simulate the server dying after the event and state writes, before the totals.
  const realUpdateOne = Announcement.collection.updateOne;
  Announcement.collection.updateOne = async () => {
    throw new Error('simulated crash');
  };
  let crashed;
  try {
    crashed = await event(memberToken, a.id, 'impression', { eventId, sessionId });
  } finally {
    Announcement.collection.updateOne = realUpdateOne;
  }
  assert.equal(crashed.status, 500);
  assert.equal(await AnnouncementEvent.countDocuments({ announcementId: a.id }), 0, 'event rolled back');
  assert.equal(await AnnouncementUserState.countDocuments({ announcementId: a.id }), 0, 'state rolled back');
  assert.deepEqual((await Announcement.findById(a.id).lean()).stats ?? { seen: 0, impressions: 0, clicks: 0 }, { seen: 0, impressions: 0, clicks: 0 });

  // The app retries with the same eventId: recorded exactly once, everything consistent.
  const retry = await event(memberToken, a.id, 'impression', { eventId, sessionId });
  assert.equal(retry.status, 201);
  assert.equal((await event(memberToken, a.id, 'impression', { eventId, sessionId })).body.data.recorded, false);
  await event(memberToken, a.id, 'primaryClick', { sessionId });
  assert.equal(await AnnouncementEvent.countDocuments({ announcementId: a.id }), 2);
  const state = await AnnouncementUserState.findOne({ announcementId: a.id }).lean();
  assert.equal(state.impressions, 1);
  const stats = (await Announcement.findById(a.id).lean()).stats;
  assert.deepEqual({ seen: stats.seen, impressions: stats.impressions, clicks: stats.clicks }, { seen: 1, impressions: 1, clicks: 1 });
  const analytics = await req('GET', `/api/admin/announcements/${a.id}/analytics`);
  assert.equal(analytics.status, 200);
  assert.equal(analytics.body.data.totals.impressions, 1);
});

test('DEF-ANN-005: recountAnnouncementStats repairs drifted totals from the stored events (dry run by default)', async () => {
  const { recountAnnouncementStats } = await import('../../src/services/announcement.service.js');
  const a = await created({ frequency: 'everyOpen' });
  const other = await appMember('android');
  await event(memberToken, a.id, 'impression');
  await event(memberToken, a.id, 'impression');
  await event(other.token, a.id, 'impression');
  await event(memberToken, a.id, 'secondaryClick');
  // Totals drifted (as a pre-transaction crash could leave them).
  await Announcement.collection.updateOne({ _id: new mongoose.Types.ObjectId(a.id) }, { $set: { 'stats.seen': 5, 'stats.impressions': 1, 'stats.clicks': 0 } });

  const dry = await recountAnnouncementStats(a.id);
  assert.equal(dry.changed, true);
  assert.deepEqual(dry.before, { seen: 5, impressions: 1, clicks: 0 });
  assert.deepEqual(dry.after, { seen: 2, impressions: 3, clicks: 1 });
  assert.equal((await Announcement.findById(a.id).lean()).stats.seen, 5, 'dry run writes nothing');

  const applied = await recountAnnouncementStats(a.id, { apply: true });
  assert.equal(applied.changed, true);
  const stats = (await Announcement.findById(a.id).lean()).stats;
  assert.deepEqual({ seen: stats.seen, impressions: stats.impressions, clicks: stats.clicks }, { seen: 2, impressions: 3, clicks: 1 });
  assert.equal((await recountAnnouncementStats(a.id)).changed, false);
  assert.equal(await AnnouncementEvent.countDocuments({ announcementId: a.id }), 4, 'events untouched');
});

test('events: live + audience for impressions, clicks accepted 24 h after the end, body validated, rate limited', async () => {
  const draft = await created({ state: 'draft' });
  assert.equal((await event(memberToken, draft.id, 'impression')).status, 404);
  const iosOnly = await created({ audience: 'ios' });
  assert.equal((await event(memberToken, iosOnly.id, 'impression')).status, 404, 'android member, ios announcement');
  const future = await created({ startsAt: at(H), endsAt: at(D) });
  assert.equal((await event(memberToken, future.id, 'impression')).status, 404);

  const a = await created({ endsAt: at(D) });
  setNow(new Date(NOW.getTime() + D + H));
  assert.equal((await event(memberToken, a.id, 'impression')).status, 404, 'expired: no impression');
  assert.equal((await event(memberToken, a.id, 'primaryClick')).status, 201, 'late click within 24 h');
  setNow(new Date(NOW.getTime() + 2 * D + H));
  assert.equal((await event(memberToken, a.id, 'primaryClick')).status, 404, 'after 24 h');
  setNow(NOW);

  const live = await created({ frequency: 'everyOpen' });
  const post = (body) => server.request('POST', `/api/announcements/${live.id}/events`, { token: memberToken, body });
  assert.equal((await post({ eventId: 'x', type: 'impression', sessionId: randomUUID() })).status, 400);
  assert.equal((await post({ eventId: randomUUID(), type: 'view', sessionId: randomUUID() })).status, 400);
  assert.equal((await post({ eventId: randomUUID(), type: 'impression', sessionId: randomUUID(), extra: 1 })).status, 400);

  resetRateLimits();
  const statuses = [];
  for (let i = 0; i < 61; i += 1) statuses.push((await event(memberToken, live.id, 'navigationFailed')).status);
  assert.equal(statuses.filter((s) => s === 201).length, 60);
  assert.equal(statuses.at(-1), 429);
});

// --- analytics -------------------------------------------------------------------------------

test('analytics: totals, platform split, daily series in the announcement timezone, range bounds', async () => {
  const a = await created({ startsAt: at(-D), endsAt: at(10 * D) });
  const iosUser = legacyToken(await seedUser());
  const ios = { headers: { 'X-App-Platform': 'ios' } };
  const other = await appMember('android');

  // Day 1 (15 Dec IST): two android users, one ios user.
  await event(memberToken, a.id, 'impression');
  await event(memberToken, a.id, 'impression');
  await event(other.token, a.id, 'impression');
  await event(iosUser, a.id, 'impression', ios);
  await event(memberToken, a.id, 'primaryClick');
  assert.equal((await event(other.token, a.id, 'dismiss')).status, 400, 'a dismissal is refused, never counted');
  await event(iosUser, a.id, 'acknowledge', ios);
  await event(iosUser, a.id, 'navigationFailed', ios);
  // Day 2 (16 Dec IST, 00:30): 19:00 UTC on the 15th.
  setNow(new Date('2026-12-15T19:00:00.000Z'));
  await event(iosUser, a.id, 'impression', ios);
  await event(iosUser, a.id, 'secondaryClick', ios);
  setNow(new Date('2026-12-16T06:00:00.000Z'));

  const res = await req('GET', `/api/admin/announcements/${a.id}/analytics`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const data = res.body.data;
  assert.deepEqual(data.totals, {
    impressions: 5, uniqueUsers: 3, dismissals: 0, acknowledgements: 2, primaryClicks: 1, secondaryClicks: 1,
    navigationFailures: 1, ctr: 0.4, ackRate: 0.6667,
  });
  assert.deepEqual(data.platforms, {
    android: { impressions: 3, uniqueUsers: 2, clicks: 1 },
    ios: { impressions: 2, uniqueUsers: 1, clicks: 1 },
  });
  assert.deepEqual(data.daily, [
    { day: '2026-12-14', impressions: 0, clicks: 0 },
    { day: '2026-12-15', impressions: 4, clicks: 1 },
    { day: '2026-12-16', impressions: 1, clicks: 1 },
  ]);

  const one = (await req('GET', `/api/admin/announcements/${a.id}/analytics?from=2026-12-16&to=2026-12-16`)).body.data;
  assert.equal(one.totals.impressions, 1);
  assert.equal(one.totals.ctr, 1);
  assert.equal((await req('GET', `/api/admin/announcements/${a.id}/analytics?from=2025-01-01&to=2026-12-16`)).status, 400, '> 366 days');
  assert.equal((await req('GET', `/api/admin/announcements/${a.id}/analytics?from=2026-12-16&to=2026-12-15`)).status, 400);
  assert.equal((await req('GET', `/api/admin/announcements/${a.id}/analytics?from=bad`)).status, 400);

  const empty = await created({ state: 'draft' });
  const zero = (await req('GET', `/api/admin/announcements/${empty.id}/analytics`)).body.data;
  assert.equal(zero.totals.ctr, 0);
  assert.equal(zero.totals.ackRate, 0);
});
