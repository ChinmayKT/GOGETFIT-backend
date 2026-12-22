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
const dataset = (user = admin) => server.request('GET', '/api/admin/share-analytics', { token: tokenFor(user) });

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

test('a member records taps; the admin dataset carries events, members and content', async () => {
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
  const { events, users, contents } = res.body.data;
  assert.equal(res.body.data.today, '2026-12-15');
  assert.equal(events.length, 4);
  assert.deepEqual(
    events.map((e) => [e.contentId, e.outcome, e.destination, e.userType, e.platform]),
    [
      ['talks:t1', 'shared', 'whatsapp', 'user', 'android'],
      ['talks:t1', 'cancelled', null, 'user', 'android'],
      ['bodyReport:bodyReport', 'shared', 'copy', 'client', 'ios'],
      ['calculator:bmi', 'notOpened', null, 'client', 'ios'],
    ],
  );
  // The business (IST) day, not the UTC one.
  assert.equal(events[0].date, '2026-12-15');
  assert.deepEqual(
    users.map((u) => [u.name, u.type, u.platform, u.profilePicture]).sort(),
    [
      ['Asha', 'user', 'android', 'https://cdn.example/uploads/asha.jpg'],
      ['Ravi', 'client', 'ios', null],
    ],
  );
  assert.deepEqual(
    contents.map((c) => [c.id, c.type, c.title]).sort(),
    [
      ['bodyReport:bodyReport', 'bodyReport', ''],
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
  const { contents } = (await dataset()).body.data;
  assert.deepEqual(
    contents.map((c) => [c.id, c.title]).sort(),
    [
      ['feed:p1', 'My GOGETFIT Journey'],
      ['feed:p2', 'Feed Post'],
    ],
  );
});

test('bad input is refused; members cannot read the dataset; sign-in is required', async () => {
  assert.equal((await share(member, { ...TALK, outcome: 'delivered' })).status, 400);
  assert.equal((await share(member, { ...TALK, contentType: 'intake', outcome: 'shared' })).status, 400);
  assert.equal((await share(member, { ...TALK, platform: 'web', outcome: 'shared' })).status, 400);
  assert.equal((await share(member, { ...TALK, contentTitle: 'x'.repeat(121), outcome: 'shared' })).status, 400);
  assert.equal((await share(null, { ...TALK, outcome: 'shared' })).status, 401);
  assert.equal((await dataset(member)).status, 403);
  assert.equal(await ShareEvent.countDocuments(), 0);
});
