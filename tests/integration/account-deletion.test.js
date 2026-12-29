import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import { AccountDeletionEvent, AccountDeletionOperation, RetainedTransactionParty } from '../../src/models/account-deletion.model.js';
import { AnnouncementEvent, AnnouncementUserState } from '../../src/models/announcement.model.js';
import AuthSession from '../../src/models/auth-session.model.js';
import BodyMetrics from '../../src/models/body-metrics.model.js';
import { BrandAmbassadorCoupon } from '../../src/models/brand-ambassador.model.js';
import CallRequest from '../../src/models/call-request.model.js';
import CartItem from '../../src/models/cart-item.model.js';
import Coach from '../../src/models/coach.model.js';
import DailyUpdate from '../../src/models/daily-update.model.js';
import DietPlan from '../../src/models/diet-plan.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import FoodLog from '../../src/models/food-log.model.js';
import GoGetFitCoins from '../../src/models/gogetfit-coins.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import Otp from '../../src/models/otp.model.js';
import PostLike from '../../src/models/post-like.model.js';
import PostSave from '../../src/models/post-save.model.js';
import Post from '../../src/models/post.model.js';
import Questionnaire from '../../src/models/questionnaire.model.js';
import ShareEvent from '../../src/models/share-event.model.js';
import Streak from '../../src/models/streak.model.js';
import { TalkEngagement, TalkEvent, TalkVideo } from '../../src/models/talks.models.js';
import UserActivityDay from '../../src/models/user-activity-day.model.js';
import User from '../../src/models/user.model.js';
import WeeklyUpdate from '../../src/models/weekly-update.model.js';
import WorkoutPlan from '../../src/models/workout-plan.model.js';
import { STEP_IMPL, requestAccountDeletion, sweepAccountDeletions } from '../../src/services/account-deletion.service.js';
import { openSession } from '../../src/services/auth-session.service.js';
import { addToCart, purchaseCartItem } from '../../src/services/cart.service.js';
import { getClientsForCoachUser } from '../../src/services/coach-dashboard.service.js';
import { startPlanForCoach } from '../../src/services/plan-lifecycle.service.js';
import { getStorage } from '../../src/services/storage/index.js';
import { resetRateLimits } from '../../src/middleware/rate-limit.middleware.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * Self-service account deletion end to end: a member with data in every
 * collection that holds personal data is deleted through the API, and then
 * everything personal is gone, transaction records are unchanged (bar the
 * stop of the live plan), the analytics event names nobody, and the account
 * can no longer authenticate.
 */
let server;
let plan;
let coachUser;
let coach;
let seq = 0;

const EXTRA = [AccountDeletionEvent, AccountDeletionOperation, RetainedTransactionParty, AuthSession, CallRequest, ShareEvent, TalkEngagement, TalkEvent, TalkVideo, WorkoutPlan];
const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const seedUser = (roles, name, extra = {}) => {
  seq += 1;
  const phone = `9177600${String(seq).padStart(5, '0')}`;
  return User.create({ phone: { raw: phone, normalized: phone, formatted: `+${phone}` }, profile: { name, email: `u${seq}@example.com` }, roles, status: 'active', ...extra });
};
const buy = async (member, at = new Date()) => {
  const item = await addToCart(member._id, { coachId: String(coach._id), planId: String(plan._id) });
  seq += 1;
  const { enrolledClientId } = await purchaseCartItem(member._id, item.id, { paymentReference: `pay_del_${seq}`, at });
  return String(enrolledClientId);
};
const startLive = async (member, enrollmentId) => {
  await DietPlan.create({
    planId: `del:${(seq += 1)}`, clientId: member._id, enrollmentId, coachId: coach._id, name: 'Diet',
    fromDate: new Date('2020-01-01T00:00:00Z'), toDate: new Date('2099-12-31T00:00:00Z'), assignedAt: new Date(),
    targets: { calories: 1800, fat: 50, carbs: 200, protein: 120 }, meals: [],
  });
  await WorkoutPlan.create({ planId: `delw:${(seq += 1)}`, clientId: member._id, coachId: coach._id, enrollmentId, name: 'Workout', assignedAt: new Date() });
  await startPlanForCoach(coachUser._id, enrollmentId);
};
const raw = (Model, doc) => Model.collection.insertOne({ _id: new mongoose.Types.ObjectId(), ...doc });
const stored = async (folder) => getStorage().save(Buffer.from(`file-${(seq += 1)}`), { folder, extension: 'jpg' });
const fileExists = (url) => getStorage().exists(getStorage().keyFor(url));

const deleteVia = (user, body = {}, token = tokenFor(user)) =>
  server.request('POST', '/api/account/delete', {
    token,
    body: { reason: 'no_longer_need_app', confirmation: 'DELETE ACCOUNT', ...body },
  });

before(async () => {
  await connectTestDb();
  await Promise.all([AccountDeletionOperation.syncIndexes(), AccountDeletionEvent.syncIndexes(), RetainedTransactionParty.syncIndexes(), ShareEvent.syncIndexes(), TalkEvent.syncIndexes()]);
  server = await startTestServer();
});

beforeEach(async () => {
  resetRateLimits();
  await clearTestDb();
  await Promise.all(EXTRA.map((M) => M.deleteMany({})));
  plan = await GogetfitPlan.create({ name: '12 WEEKS GOGETFIT PLAN', planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: 12, personsAllowed: 1, pricing: { basePrice: 4999, reward: 0 }, status: 'active' });
  coachUser = await seedUser(['user', 'coach'], 'Coach Arjun');
  coach = await Coach.create({ userId: coachUser._id, profile: { level: 'LEVEL 1', description: 'Bio' }, status: 'active' });
});

after(async () => {
  await Promise.all(EXTRA.map((M) => M.deleteMany({})));
  await server.close();
  await disconnectTestDb();
});

/** A member with something in every personal collection, a live paid plan, and an old completed one. */
const seedFullMember = async () => {
  const member = await seedUser(['user', 'client'], 'Ravi Kumar');
  const other = await seedUser(['user'], 'Other Member');
  const uid = member._id;
  const enrollmentId = await buy(member);
  await startLive(member, enrollmentId);

  const avatar = await stored('profile');
  await User.updateOne({ _id: uid }, { $set: { 'profile.profilePicture': avatar } });
  const files = {
    avatar,
    weekly: await stored(`weekly-updates/${uid}/2026-12-20/front`),
    meal: await stored(`food-logs/${uid}/2026-12-20/meal-1`),
    body: await stored(`body-metrics/${enrollmentId}/front`),
  };
  const othersPost = await Post.collection.insertOne({ authorUserId: other._id, authorType: 'member', status: 'published', likeCount: 1, title: 'theirs' });
  const myPost = await Post.collection.insertOne({ authorUserId: uid, authorType: 'member', status: 'published', likeCount: 1, title: 'mine' });
  files.post = await stored(`posts/${myPost.insertedId}/media-0`);
  await raw(PostLike, { postId: othersPost.insertedId, userId: uid, createdAt: new Date() });
  await raw(PostLike, { postId: myPost.insertedId, userId: other._id, createdAt: new Date() });
  await raw(PostSave, { postId: othersPost.insertedId, userId: uid, createdAt: new Date() });
  await raw(PostSave, { postId: myPost.insertedId, userId: other._id, createdAt: new Date() });
  const talk = await TalkVideo.collection.insertOne({ title: 'Talk', hifiCount: 2, saveCount: 1, youtubeVideoId: `yt${seq}` });
  await raw(TalkEngagement, { talksVideoId: talk.insertedId, userId: uid, hifi: true, saved: true });
  await raw(TalkEvent, { talksVideoId: talk.insertedId, userId: uid, kind: 'open', day: '2026-12-20' });
  await raw(ShareEvent, { userId: uid, contentType: 'feed', contentId: 'x', platform: 'android', userType: 'client', outcome: 'shared', createdAt: new Date() });
  await raw(UserActivityDay, { userId: uid, day: '2026-12-20', platform: 'android' });
  await raw(AnnouncementUserState, { announcementId: new mongoose.Types.ObjectId(), userId: uid, impressions: 1 });
  await raw(AnnouncementEvent, { announcementId: new mongoose.Types.ObjectId(), userId: uid, type: 'impression', sessionId: 's', eventId: `e${seq}`, createdAt: new Date() });
  await raw(DailyUpdate, { clientId: uid, date: '2026-12-20' });
  await raw(FoodLog, { clientId: uid, logDate: '2026-12-20' });
  await raw(WeeklyUpdate, { clientId: uid, reportDate: '2026-12-20', status: 'submitted' });
  await raw(BodyMetrics, { userId: uid, enrollmentId: new mongoose.Types.ObjectId(enrollmentId) });
  await raw(Questionnaire, { userId: uid, enrollmentId: new mongoose.Types.ObjectId(enrollmentId), coachId: coach._id });
  await raw(Streak, { clientId: uid, userId: uid });
  await GoGetFitCoins.collection.updateOne({ clientId: uid }, { $set: { userId: uid, balance: 5 } }, { upsert: true });
  await raw(CallRequest, { userId: uid, phoneNumber: member.phone.normalized, callStatus: 'DONE', requestedAt: new Date() });
  await raw(CartItem, { userId: uid, coachId: coach._id, planId: plan._id, status: 'active', addedAt: new Date() });
  // A real device session: the token the app holds (pre-session tokens stop working once one exists).
  const { token } = await openSession(member, { kind: 'app', platform: 'android' });
  // A legacy cart line marked purchased: part of the order record.
  await raw(CartItem, { userId: uid, coachId: coach._id, planId: plan._id, status: 'purchased', addedAt: new Date() });
  await raw(Otp, { phoneNormalized: member.phone.normalized, codeHash: 'x', expiresAt: new Date(Date.now() + 60_000) });
  return { member, other, token, enrollmentId, files, myPostId: myPost.insertedId, othersPostId: othersPost.insertedId, talkId: talk.insertedId };
};

test('a member deletes their account: personal data and files are gone, transactions stay, the event names nobody', async () => {
  const s = await seedFullMember();
  const uid = s.member._id;
  const before = await EnrolledClient.findById(s.enrollmentId).lean();
  const purchasedLine = await CartItem.findOne({ userId: uid, status: 'purchased' }).lean();
  assert.ok(purchasedLine, 'the purchase left a purchased cart line');

  assert.equal(await AuthSession.countDocuments({ userId: uid }), 1);
  const res = await deleteVia(s.member, { reason: 'privacy_concerns', feedback: 'call me on 98450 12345 or mail ravi@x.com' }, s.token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.status, 'completed');

  // Personal records: none left.
  assert.equal(await User.exists({ _id: uid }), null);
  for (const [Model, filter] of [
    [DailyUpdate, { clientId: uid }], [FoodLog, { clientId: uid }], [WeeklyUpdate, { clientId: uid }],
    [BodyMetrics, { userId: uid }], [Questionnaire, { userId: uid }], [DietPlan, { clientId: uid }],
    [WorkoutPlan, { clientId: uid }], [Streak, { clientId: uid }], [GoGetFitCoins, { clientId: uid }],
    [PostLike, { userId: uid }], [PostSave, { userId: uid }], [TalkEngagement, { userId: uid }],
    [AnnouncementUserState, { userId: uid }], [CallRequest, { userId: uid }], [AuthSession, { userId: uid }],
    [Post, { authorUserId: uid }], [Otp, { phoneNormalized: s.member.phone.normalized }],
    [CartItem, { userId: uid, status: { $ne: 'purchased' } }],
    // Counting analytics are re-keyed, never left on the account.
    [UserActivityDay, { userId: uid }], [ShareEvent, { userId: uid }], [TalkEvent, { userId: uid }], [AnnouncementEvent, { userId: uid }],
  ]) {
    assert.equal(await Model.countDocuments(filter), 0, `${Model.modelName} still holds the account's records`);
  }
  // ... but their counts are intact.
  assert.equal(await UserActivityDay.countDocuments({ day: '2026-12-20' }), 1);
  assert.equal(await ShareEvent.countDocuments({}), 1);
  // Shared content: everyone's marks on the deleted post are gone; their own post's like count dropped.
  assert.equal(await PostLike.countDocuments({ postId: s.myPostId }), 0);
  assert.equal(await PostSave.countDocuments({ postId: s.myPostId }), 0);
  assert.equal((await Post.findById(s.othersPostId).lean()).likeCount, 0);
  const talk = await TalkVideo.findById(s.talkId).lean();
  assert.equal(talk.hifiCount, 1);
  assert.equal(talk.saveCount, 0);

  // Files: every one removed.
  for (const [name, url] of Object.entries(s.files)) assert.equal(await fileExists(url), false, `${name} file still stored`);

  // Transactions: the enrollment is unchanged except the stop of the live plan.
  const afterDoc = await EnrolledClient.findById(s.enrollmentId).lean();
  assert.ok(afterDoc.stoppedAt instanceof Date);
  assert.equal(String(afterDoc.stoppedBy), String(uid));
  const strip = ({ stoppedAt, stoppedBy, updatedBy, updatedAt, ...rest }) => rest;
  assert.deepEqual(strip(afterDoc), strip(before));
  assert.deepEqual(await CartItem.findById(purchasedLine._id).lean(), purchasedLine, 'the purchased cart line is untouched');

  // The retained transaction party keeps the customer for the order record.
  const party = await RetainedTransactionParty.findOne({ formerUserId: uid }).lean();
  assert.equal(party.name, 'Ravi Kumar');
  assert.equal(party.phone.normalized, s.member.phone.normalized);
  assert.deepEqual(party.retainedFor, ['customer']);
  assert.ok(party.purgeAfter > new Date(Date.now() + 7.9 * 365 * 86_400_000));

  // The analytics event: reason, status, times - nothing that identifies.
  const events = await AccountDeletionEvent.find({}).lean();
  assert.equal(events.length, 1);
  const [event] = events;
  assert.deepEqual(Object.keys(event).sort(), ['_id', 'accountType', 'deletedAt', 'deletionDurationMs', 'expiresAt', 'feedback', 'feedbackExpiresAt', 'reason', 'requestedAt', 'schemaVersion', 'status']);
  assert.equal(event.status, 'deleted');
  assert.equal(event.reason, 'privacy_concerns');
  assert.equal(event.accountType, 'member');
  assert.equal(event.feedback, 'call me on [number] or mail [email]');
  const serialized = JSON.stringify(event);
  for (const secret of [String(uid), s.member.phone.normalized, 'Ravi', 'ravi@x.com']) assert.ok(!serialized.includes(secret), `event contains ${secret}`);
  // The operation forgot the account.
  const op = await AccountDeletionOperation.findOne({}).lean();
  assert.equal(op.status, 'completed');
  assert.equal(op.userId, undefined);
  assert.ok(op.expiresAt);

  // The account can no longer authenticate.
  const me = await server.request('GET', '/api/users/me', { token: s.token });
  assert.equal(me.status, 401);
});

test('the request is validated: exact phrase, known reason, feedback up to 200 characters, no user id, signed in', async () => {
  const member = await seedUser(['user'], 'M');
  for (const [body, why] of [
    [{ confirmation: 'delete account' }, 'lower-case phrase'],
    [{ confirmation: 'DELETE ACCOUNT ' }, 'trailing space'],
    [{ reason: 'bored' }, 'unknown reason'],
    [{ feedback: 'x'.repeat(201) }, '201 characters'],
    [{ userId: String(new mongoose.Types.ObjectId()) }, 'a user id in the body'],
  ]) {
    const res = await deleteVia(member, body);
    assert.equal(res.status, 400, why);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR', why);
  }
  assert.ok(await User.exists({ _id: member._id }), 'nothing was deleted');
  resetRateLimits();
  const ok200 = await deleteVia(member, { feedback: 'x'.repeat(200) });
  assert.equal(ok200.status, 200, '200 characters is allowed');

  const anonymous = await server.request('POST', '/api/account/delete', { body: { reason: 'other', confirmation: 'DELETE ACCOUNT' } });
  assert.equal(anonymous.status, 401);
});

test('a coach with an active or upcoming client is refused and nothing is touched', async () => {
  const member = await seedUser(['user', 'client'], 'Client');
  await buy(member); // bought, not started: an upcoming client
  const eligibility = await server.request('GET', '/api/account/deletion-eligibility', { token: tokenFor(coachUser) });
  assert.equal(eligibility.status, 200);
  assert.equal(eligibility.body.data.allowed, false);
  assert.equal(eligibility.body.data.code, 'COACH_HAS_ACTIVE_CLIENTS');
  assert.match(eligibility.body.data.message, /contact GOGETFIT Admin/);

  const res = await deleteVia(coachUser);
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'COACH_HAS_ACTIVE_CLIENTS');
  assert.ok(await User.exists({ _id: coachUser._id, status: 'active' }));
  assert.equal((await Coach.findById(coach._id).lean()).status, 'active');
  assert.equal(await AccountDeletionEvent.countDocuments({}), 0);
  assert.equal(await AccountDeletionOperation.countDocuments({}), 0);
});

test('a coach with only finished clients is deleted; the Coach record stays for past sales, emptied and hidden', async () => {
  const member = await seedUser(['user', 'client'], 'Old Client');
  const enrollmentId = await buy(member);
  await EnrolledClient.updateOne({ _id: enrollmentId }, { $set: { stoppedAt: new Date() } });
  const cover = await stored(`coaches/${coach._id}/cover`);
  await Coach.updateOne({ _id: coach._id }, { $set: { 'profile.coverPicture': { url: cover, storageKey: 'k' } } });

  const res = await deleteVia(coachUser, { reason: 'other' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const after = await Coach.findById(coach._id).lean();
  assert.equal(after.status, 'inactive');
  assert.equal(after.profile.coverPicture, null);
  assert.equal(after.profile.description, null);
  assert.equal(await fileExists(cover), false);
  assert.ok(await EnrolledClient.exists({ _id: enrollmentId, coachId: coach._id }), 'the sale keeps its coach');
  const party = await RetainedTransactionParty.findOne({ formerUserId: coachUser._id }).lean();
  assert.deepEqual(party.retainedFor, ['coach']);
  assert.equal((await AccountDeletionEvent.findOne({}).lean()).accountType, 'coach');

  // The admin coach list still lists the record, under the retained name, marked deleted.
  const admin = await seedUser(['user', 'admin'], 'Admin');
  const list = await server.request('GET', '/api/admin/coaches', { token: tokenFor(admin) });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const rows = list.body.data.coaches ?? list.body.data.rows;
  const row = rows.find((r) => r.id === String(coach._id));
  assert.equal(row.user.name, coachUser.profile.name);
  assert.equal(row.user.accountDeleted, true);
  const detail = await server.request('GET', `/api/admin/coaches/${coach._id}`, { token: tokenFor(admin) });
  assert.equal(detail.status, 200);
  assert.equal((detail.body.data.coach ?? detail.body.data).user.accountDeleted, true);
  // Nobody is behind the record any more: it cannot be switched back on.
  const reactivate = await server.request('PATCH', `/api/admin/coaches/${coach._id}`, { token: tokenFor(admin), body: { status: 'active' } });
  assert.equal(reactivate.status, 409, JSON.stringify(reactivate.body));
  assert.equal(reactivate.body.error.code, 'COACH_ACCOUNT_DELETED');
  assert.equal((await Coach.findById(coach._id).lean()).status, 'inactive');
});

test('the only admin is refused; an admin with another admin is deleted', async () => {
  const admin = await seedUser(['user', 'admin'], 'Admin One');
  const refused = await deleteVia(admin);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'LAST_ADMIN_ACCOUNT');
  await seedUser(['user', 'admin'], 'Admin Two');
  assert.equal((await deleteVia(admin)).status, 200);
});

test('an ambassador is deleted: the coupon stops working, referrals stay, the party is retained', async () => {
  const amb = await seedUser(['user'], 'Ambassador');
  await BrandAmbassadorCoupon.create({ userId: amb._id, couponCode: `AMB${seq}`, discountValue: 10, commissionValue: 10 });
  assert.equal((await deleteVia(amb)).status, 200);
  assert.equal((await BrandAmbassadorCoupon.findOne({ userId: amb._id }).lean()).status, 'inactive');
  assert.deepEqual((await RetainedTransactionParty.findOne({ formerUserId: amb._id }).lean()).retainedFor, ['ambassador']);

  // The admin ambassador list keeps the row with the retained name, marked deleted.
  const admin = await seedUser(['user', 'admin'], 'Admin');
  const list = await server.request('GET', '/api/admin/ambassadors', { token: tokenFor(admin) });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const row = (list.body.data.ambassadors ?? list.body.data.rows).find((r) => r.userId === String(amb._id));
  assert.equal(row.name, 'Ambassador');
  assert.equal(row.accountDeleted, true);
  assert.equal(row.status, 'Inactive');
});

test('a member without purchases leaves no retained record', async () => {
  const member = await seedUser(['user'], 'No Orders');
  assert.equal((await deleteVia(member)).status, 200);
  assert.equal(await RetainedTransactionParty.countDocuments({}), 0);
});

test('a failed step: 503 with a status token, the account is locked, the sweep finishes it, the event becomes deleted', async () => {
  const s = await seedFullMember();
  const original = STEP_IMPL.deleteContent;
  STEP_IMPL.deleteContent = async () => {
    throw Object.assign(new Error('simulated outage'), { name: 'MongoNetworkError' });
  };
  let res;
  try {
    res = await deleteVia(s.member, {}, s.token);
  } finally {
    STEP_IMPL.deleteContent = original;
  }
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'ACCOUNT_DELETION_PENDING');
  const { statusToken } = res.body.error.details;
  assert.ok(statusToken);

  // Locked: the account's token is refused, the user still exists.
  assert.equal((await User.findById(s.member._id).lean()).status, 'deleting');
  assert.equal((await server.request('GET', '/api/users/me', { token: s.token })).status, 401);
  const op = await AccountDeletionOperation.findOne({}).lean();
  assert.equal(op.status, 'failed_retryable');
  assert.equal(op.lastError, 'deleteContent:MongoNetworkError');
  assert.equal((await AccountDeletionEvent.findOne({}).lean()).status, 'pending');
  const polled = await server.request('GET', `/api/account/deletion-status/${statusToken}`);
  assert.deepEqual(polled.body.data, { status: 'processing' });

  // The sweep retries once the backoff has passed and resumes at the failed step.
  const result = await sweepAccountDeletions(new Date(Date.now() + 2 * 60 * 60 * 1000));
  assert.equal(result.completed, 1);
  assert.equal(await User.exists({ _id: s.member._id }), null);
  assert.equal(await DailyUpdate.countDocuments({ clientId: s.member._id }), 0);
  assert.equal((await AccountDeletionEvent.findOne({}).lean()).status, 'deleted');
  assert.deepEqual((await server.request('GET', `/api/account/deletion-status/${statusToken}`)).body.data, { status: 'completed' });
  assert.equal((await server.request('GET', '/api/account/deletion-status/not-a-real-token-123456')).status, 404);
});

test('duplicate concurrent requests: one deletion, one event, both callers told it completed', async () => {
  const member = await seedUser(['user'], 'Double Tap');
  const input = { reason: 'too_expensive', feedback: null };
  const [a, b] = await Promise.all([requestAccountDeletion(member, input), requestAccountDeletion(member, input)]);
  assert.deepEqual(a, { status: 'completed' });
  assert.deepEqual(b, { status: 'completed' });
  assert.equal(await AccountDeletionEvent.countDocuments({}), 1);
  assert.equal(await AccountDeletionOperation.countDocuments({}), 1);
});

test('after deletion the coach roster no longer lists the member; the admin order list still shows the customer', async () => {
  const member = await seedUser(['user', 'client'], 'Leaving Member');
  const enrollmentId = await buy(member);
  const keeper = await seedUser(['user', 'client'], 'Staying Member');
  await buy(keeper);
  assert.equal((await deleteVia(member)).status, 200);

  const roster = await getClientsForCoachUser(coachUser._id, {});
  const names = roster.clients.map((c) => c.client?.name ?? c.user?.name ?? c.name);
  assert.ok(!JSON.stringify(roster).includes(String(member._id)), 'the deleted member is not on the coach roster');
  assert.ok(names.length >= 1);
  const detail = await server.request('GET', `/api/coach/clients/${member._id}/enrollments`, { token: tokenFor(coachUser) });
  assert.equal(detail.status, 404);

  const admin = await seedUser(['user', 'admin'], 'Admin');
  const orders = await server.request('GET', '/api/admin/enrolled-clients', { token: tokenFor(admin) });
  assert.equal(orders.status, 200, JSON.stringify(orders.body));
  const rows = orders.body.data.enrolledClients ?? orders.body.data.rows ?? orders.body.data.items ?? orders.body.data;
  const row = rows.find((r) => r.id === enrollmentId);
  assert.equal(row.client.name, 'Leaving Member');
  assert.equal(row.client.phone, member.phone.normalized);
  assert.equal(row.client.accountDeleted, true);
  // Finance can still find the order by the retained name or phone.
  for (const term of ['Leaving Member', member.phone.normalized.slice(-6)]) {
    const found = await server.request('GET', `/api/admin/enrolled-clients?search=${encodeURIComponent(term)}`, { token: tokenFor(admin) });
    assert.deepEqual(found.body.data.enrolledClients.map((r) => r.id), [enrollmentId], term);
  }
});

test('admin analytics: KPIs, reasons, trend, records search and CSV export - admin only, no personal data', async () => {
  for (const [reason, name] of [['privacy_concerns', 'A'], ['privacy_concerns', 'B'], ['too_expensive', 'C']]) {
    const u = await seedUser(['user'], `Gone ${name}`);
    assert.equal((await deleteVia(u, { reason })).status, 200);
  }
  const admin = await seedUser(['user', 'admin'], 'Admin');
  const member = await seedUser(['user'], 'Nosy');
  assert.equal((await server.request('GET', '/api/admin/account-deletions', { token: tokenFor(member) })).status, 403);

  const summary = await server.request('GET', '/api/admin/account-deletions', { token: tokenFor(admin) });
  assert.equal(summary.status, 200, JSON.stringify(summary.body));
  const d = summary.body.data;
  assert.equal(d.kpis.totalDeleted, 3);
  assert.equal(d.kpis.thisWeek, 3);
  assert.equal(d.kpis.thisMonth, 3);
  assert.equal(d.kpis.successRate, 100);
  const privacy = d.reasons.find((r) => r.reason === 'privacy_concerns');
  assert.deepEqual([privacy.count, privacy.percent, privacy.label], [2, 66.7, 'Privacy concerns']);
  assert.equal(d.reasons.length, 7);
  assert.equal(d.granularity, 'day');
  assert.equal(d.trend.length, 30);
  assert.equal(d.trend.at(-1).count, 3);

  const records = await server.request('GET', '/api/admin/account-deletions/records?search=privacy', { token: tokenFor(admin) });
  assert.equal(records.body.data.records.length, 2);
  assert.deepEqual(Object.keys(records.body.data.records[0]).sort(), ['deletedAt', 'id', 'reason', 'reasonLabel', 'requestedAt', 'status']);
  assert.equal(records.body.data.pagination.total, 2);

  const csv = await server.request('GET', '/api/admin/account-deletions/export', { token: tokenFor(admin) });
  assert.equal(csv.status, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  const lines = csv.body.trim().split('\n');
  assert.equal(lines[0], '#,Deleted At (IST),Reason,Status');
  assert.equal(lines.length, 4);
  assert.ok(!/Gone|91776/.test(csv.body), 'no names or phones in the export');

  const bad = await server.request('GET', '/api/admin/account-deletions?from=2026-13-01', { token: tokenFor(admin) });
  assert.equal(bad.status, 400);
});
