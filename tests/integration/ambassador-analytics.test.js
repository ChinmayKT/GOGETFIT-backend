import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import User from '../../src/models/user.model.js';
import Coach from '../../src/models/coach.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import { BrandAmbassadorReferral } from '../../src/models/brand-ambassador.model.js';
import { recordReferralForEnrollment } from '../../src/services/brand-ambassador.service.js';
import { enrollmentStatusOf } from '../../src/services/ambassador-analytics.service.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * Brand Ambassador Analytics reads the existing coupon attribution only
 * (enrolledclients.ambassadorCouponId -> brand_ambassador_referrals). These
 * tests buy through the real cart flow and check every figure against it.
 */

let server;
let adminToken;
let coach;
let plan;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const seedUser = (phone, name, roles = ['user']) =>
  User.create({ phone: { raw: phone, normalized: phone }, profile: { name, email: `${phone}@example.com` }, roles, status: 'active' });
const req = (method, path, token, body) => server.request(method, path, { token, body });
const analytics = (query = '') => req('GET', `/api/admin/ambassador-analytics${query}`, adminToken);

const registerAmbassador = async (phone, name) => {
  const user = await seedUser(phone, name);
  const res = await req('POST', '/api/ambassadors/register', tokenFor(user));
  return { user, ...res.body.data.ambassador };
};

const DEC_10 = '2026-12-10T06:00:00.000Z';

/**
 * Pins an order's referral to [at]. Checkout stamps the real time; tests need
 * fixed dates (the raw collection, because purchasedAt is immutable in the model).
 */
const pinPurchase = (orderId, at) =>
  BrandAmbassadorReferral.collection.updateOne({ orderId: new mongoose.Types.ObjectId(String(orderId)) }, { $set: { purchasedAt: new Date(at) } });

/** A customer's checkout with [code]: cart -> purchase, as the app does, dated [at]. */
const buyWithCode = async (customer, code, paymentReference, at = DEC_10) => {
  const token = tokenFor(customer);
  const added = await req('POST', '/api/users/me/cart', token, { coachId: String(coach._id), planId: String(plan._id) });
  const id = added.body.data.item.id;
  const bought = await req('POST', `/api/users/me/cart/${id}/purchase`, token, { couponCode: code, paymentReference });
  assert.equal(bought.status, 201, JSON.stringify(bought.body));
  const enrolledClientId = bought.body.data.enrolledClient.id;
  await pinPurchase(enrolledClientId, at);
  return { enrolledClientId };
};

/** An order whose payment is not (yet) Success - the app's checkout cannot produce one today. */
const orderWithStatus = async (customer, ambassador, status, amount = 9500) => {
  const order = await EnrolledClient.create({
    userId: customer._id,
    planId: plan._id,
    ambassadorCouponId: ambassador.id,
    enrollDate: new Date(),
    payment: { transactionId: `pay_${status}_${customer._id}`, amount, currency: 'INR', originalAmount: 10000, discountPercent: 5, status, paidAt: null },
  });
  await recordReferralForEnrollment(order._id);
  await pinPurchase(order._id, DEC_10);
  return order;
};

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  const admin = await seedUser('918000000000', 'Admin One', ['user', 'admin']);
  adminToken = tokenFor(admin);
  const coachUser = await seedUser('917000000001', 'Coach Prajwal', ['user', 'coach']);
  coach = await Coach.create({ userId: coachUser._id, profile: { level: 'LEVEL 1' }, status: 'active' });
  plan = await GogetfitPlan.create({
    name: '12 WEEKS GOGETFIT PLAN',
    planType: 'Enrollment',
    coachLevel: 'LEVEL 1',
    durationWeeks: 12,
    personsAllowed: 1,
    pricing: { basePrice: 10000, reward: null },
    status: 'active',
  });
});

after(async () => {
  await server.close();
  await disconnectTestDb();
});

test('admin only: members cannot read ambassador analytics', async () => {
  const member = await seedUser('919000000009', 'Member');
  const res = await req('GET', '/api/admin/ambassador-analytics', tokenFor(member));
  assert.equal(res.status, 403);
  assert.equal((await req('GET', '/api/admin/ambassador-analytics')).status, 401);
});

test('a purchase with an ambassador code is counted for that ambassador only, with its paid amount and discount', async () => {
  const chinmay = await registerAmbassador('919000000001', 'Chinmay K T');
  const asha = await registerAmbassador('919000000002', 'Asha Rao');
  const rahul = await seedUser('919000000003', 'Rahul Verma');
  const meera = await seedUser('919000000004', 'Meera Iyer');
  await User.updateOne({ 'phone.normalized': '919000000002' }, { $set: { 'profile.profilePicture': 'https://cdn.example/uploads/asha.jpg' } });
  await buyWithCode(rahul, chinmay.couponCode, 'pay_r1');
  await buyWithCode(meera, asha.couponCode, 'pay_m1');

  const res = await analytics('?from=2026-12-01&to=2026-12-31');
  assert.equal(res.status, 200);
  const d = res.body.data;
  assert.equal(d.share.tracked, false);
  assert.equal(d.totals.totalAmbassadors, 2);
  assert.equal(d.totals.couponUses, 2);
  assert.equal(d.totals.uniqueCouponUsers, 2);
  assert.equal(d.totals.paidEnrollments, 2);
  assert.equal(d.totals.revenue, 9500 * 2);
  assert.equal(d.totals.discountGranted, 500 * 2);

  const row = (code) => d.ambassadors.find((a) => a.couponCode === code);
  assert.equal(row(chinmay.couponCode).name, 'Chinmay K T');
  assert.equal(row(chinmay.couponCode).couponUses, 1);
  assert.equal(row(chinmay.couponCode).revenue, 9500);
  assert.equal(row(asha.couponCode).couponUses, 1);
  // The ambassador's own avatar, for the portal's Avatar; null without one.
  assert.equal(row(asha.couponCode).profilePicture, 'https://cdn.example/uploads/asha.jpg');
  assert.equal(row(chinmay.couponCode).profilePicture, null);

  // The coupon filter keeps one ambassador's codes apart from another's.
  const only = (await analytics(`?from=2026-12-01&to=2026-12-31&couponCode=${chinmay.couponCode.toLowerCase()}`)).body.data;
  assert.equal(only.totals.couponUses, 1);
  assert.deepEqual(only.ambassadors.map((a) => a.couponCode), [chinmay.couponCode]);
  assert.equal(only.daily.length, 1);
  assert.equal(only.daily[0].day, '2026-12-10');
});

test('failed payments earn nothing, pending ones are not revenue, and a repeated payment event counts once', async () => {
  const chinmay = await registerAmbassador('919000000001', 'Chinmay K T');
  const rahul = await seedUser('919000000003', 'Rahul Verma');
  const meera = await seedUser('919000000004', 'Meera Iyer');
  const dev = await seedUser('919000000005', 'Dev Patel');

  await buyWithCode(rahul, chinmay.couponCode, 'pay_ok');
  const pending = await orderWithStatus(meera, chinmay, 'Pending');
  await orderWithStatus(dev, chinmay, 'Failed');

  // A duplicate confirmation for the same order finds the existing referral.
  await recordReferralForEnrollment(pending._id);
  assert.equal(await BrandAmbassadorReferral.countDocuments({ orderId: pending._id }), 1);

  const t = (await analytics('?from=2026-12-01&to=2026-12-31')).body.data.totals;
  assert.equal(t.couponUses, 2, 'the failed order has no referral');
  assert.equal(t.enrollments, 2);
  assert.equal(t.paidEnrollments, 1);
  assert.equal(t.pendingEnrollments, 1);
  assert.equal(t.revenue, 9500);
  assert.equal(t.paidEnrollmentRate, 50);

  const pendingOnly = (await analytics('?from=2026-12-01&to=2026-12-31&paymentStatus=Pending')).body.data.totals;
  assert.equal(pendingOnly.couponUses, 1);
  assert.equal(pendingOnly.revenue, 0);
});

test('a cancelled (deleted) enrollment stays a coupon use but is not an enrollment or revenue', async () => {
  const chinmay = await registerAmbassador('919000000001', 'Chinmay K T');
  const rahul = await seedUser('919000000003', 'Rahul Verma');
  const { enrolledClientId } = await buyWithCode(rahul, chinmay.couponCode, 'pay_1');
  await buyWithCode(rahul, chinmay.couponCode, 'pay_2');
  await EnrolledClient.updateOne({ _id: enrolledClientId }, { $set: { isDeleted: true } });

  const t = (await analytics('?from=2026-12-01&to=2026-12-31')).body.data.totals;
  assert.equal(t.couponUses, 2);
  assert.equal(t.uniqueCouponUsers, 1, 'one customer bought twice');
  assert.equal(t.enrollments, 1);
  assert.equal(t.cancelledEnrollments, 1);
  assert.equal(t.revenue, 9500);
  assert.equal(t.couponEnrollmentRate, 100);

  const referrals = (await req('GET', `/api/admin/ambassadors/${chinmay.id}/referrals`, adminToken)).body.data.referrals;
  assert.deepEqual(referrals.map((r) => r.enrollmentStatus).sort(), ['cancelled', 'notStarted']);
  const cancelledOnly = (await req('GET', `/api/admin/ambassadors/${chinmay.id}/referrals?enrollmentStatus=cancelled`, adminToken)).body.data.referrals;
  assert.deepEqual(cancelledOnly.map((r) => r.enrollmentStatus), ['cancelled']);
});

test('date filters use business days and exclude purchases outside the range', async () => {
  const chinmay = await registerAmbassador('919000000001', 'Chinmay K T');
  const rahul = await seedUser('919000000003', 'Rahul Verma');
  // 2026-11-30 20:00 UTC is 1 Dec 01:30 in Asia/Kolkata.
  await buyWithCode(rahul, chinmay.couponCode, 'pay_dec1', '2026-11-30T20:00:00.000Z');
  await buyWithCode(rahul, chinmay.couponCode, 'pay_dec20', '2026-12-20T06:00:00.000Z');

  const nov = (await analytics('?from=2026-11-01&to=2026-11-30')).body.data;
  assert.equal(nov.totals.couponUses, 0);
  const early = (await analytics('?from=2026-12-01&to=2026-12-10')).body.data;
  assert.equal(early.totals.couponUses, 1);
  assert.equal(early.daily[0].day, '2026-12-01');
  const all = (await analytics('?from=2026-12-01&to=2026-12-31')).body.data;
  assert.equal(all.totals.couponUses, 2);
  // Ambassadors with no use in the period are still listed, with zeros.
  assert.equal(nov.ambassadors.length, 1);
  assert.equal(nov.ambassadors[0].revenue, 0);
});

test('rejects malformed filters', async () => {
  assert.equal((await analytics('?from=2026-13-01')).status, 400);
  assert.equal((await analytics('?from=2026-12-10&to=2026-12-01')).status, 400);
  assert.equal((await analytics('?ambassadorId=nope')).status, 400);
  assert.equal((await analytics('?enrollmentStatus=refunded')).status, 400);
});

test('enrollmentStatusOf mirrors the pipeline rules', () => {
  assert.equal(enrollmentStatusOf(null), 'cancelled');
  assert.equal(enrollmentStatusOf({ isDeleted: true, hasStarted: true }), 'cancelled');
  assert.equal(enrollmentStatusOf({ stoppedAt: new Date(), hasStarted: true }), 'stopped');
  assert.equal(enrollmentStatusOf({ hasStarted: true }), 'active');
  assert.equal(enrollmentStatusOf({}), 'notStarted');
});
