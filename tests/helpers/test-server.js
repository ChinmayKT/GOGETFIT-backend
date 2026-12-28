import http from 'node:http';

import mongoose from 'mongoose';

import app from '../../src/app.js';
import User from '../../src/models/user.model.js';
import Otp from '../../src/models/otp.model.js';
import OtpLimit from '../../src/models/otp-limit.model.js';
import MigrationConflict from '../../src/models/migration-conflict.model.js';
import FreeDietPlan from '../../src/models/free-diet-plan.model.js';
import Coach from '../../src/models/coach.model.js';
import CoachMonthlyCapacity from '../../src/models/coach-monthly-capacity.model.js';
import GogetfitPlan from '../../src/models/gogetfit-plan.model.js';
import Coupon from '../../src/models/coupon.model.js';
import Faq from '../../src/models/faq.model.js';
import Quote from '../../src/models/quote.model.js';
import IntroVideo from '../../src/models/intro-video.model.js';
import EnrolledClient from '../../src/models/enrolled-client.model.js';
import Food from '../../src/models/food.model.js';
import CartItem from '../../src/models/cart-item.model.js';
import Questionnaire from '../../src/models/questionnaire.model.js';
import BodyMetrics from '../../src/models/body-metrics.model.js';
import WeeklyUpdate from '../../src/models/weekly-update.model.js';
import DietPlan from '../../src/models/diet-plan.model.js';
import FoodLog from '../../src/models/food-log.model.js';
import DailyUpdate from '../../src/models/daily-update.model.js';
import GoGetFitCoins from '../../src/models/gogetfit-coins.model.js';
import Streak from '../../src/models/streak.model.js';
import Post from '../../src/models/post.model.js';
import PostLike from '../../src/models/post-like.model.js';
import PostSave from '../../src/models/post-save.model.js';
import UserActivityDay from '../../src/models/user-activity-day.model.js';
import { Announcement, AnnouncementEvent, AnnouncementUserState } from '../../src/models/announcement.model.js';
import {
  BrandAmbassadorActivity,
  BrandAmbassadorCoupon,
  BrandAmbassadorPayout,
  BrandAmbassadorReferral,
  BrandAmbassadorSequence,
} from '../../src/models/brand-ambassador.model.js';

/**
 * Integration tests run against a dedicated database on the configured cluster
 * so they can exercise the real unique indexes. The production database name is
 * never used.
 */
export const TEST_DB_NAME = process.env.TEST_DB_NAME || 'gogetfit_test';

/** Clusters integration tests may connect to (extend via TEST_DB_ALLOWED_HOSTS, comma-separated). */
export const TEST_DB_ALLOWED_HOSTS = [
  'gogetfit-dev.qpq15dg.mongodb.net',
  ...(process.env.TEST_DB_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
];

/** Host of a mongodb:// or mongodb+srv:// URI, without credentials, port or path. */
export const testDbHostOf = (uri) => {
  const match = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/:?,]+)/i.exec(String(uri || ''));
  return match ? match[1].toLowerCase() : '';
};

export const connectTestDb = async () => {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required to run integration tests');
  // An override must still name a test database - never the real one.
  // (A private per-run suffix such as gogetfit_test_a1 is allowed, for parallel runs.)
  if (!/_test(_[a-z0-9]+)?$/.test(TEST_DB_NAME)) throw new Error(`Refusing to use non-test database "${TEST_DB_NAME}"`);
  // And only on the development cluster: production runs on a server-local
  // mongod, so a loopback or any other host is refused unless named on purpose.
  const host = testDbHostOf(process.env.MONGODB_URI);
  if (!TEST_DB_ALLOWED_HOSTS.includes(host)) {
    throw new Error(`Refusing to run tests against host "${host}" - allowed: ${TEST_DB_ALLOWED_HOSTS.join(', ')}`);
  }

  await mongoose.connect(process.env.MONGODB_URI, { dbName: TEST_DB_NAME });

  if (mongoose.connection.name !== TEST_DB_NAME) {
    throw new Error(`Refusing to run tests against database "${mongoose.connection.name}"`);
  }

  await Promise.all([
    User.syncIndexes(),
    Otp.syncIndexes(),
    OtpLimit.syncIndexes(),
    MigrationConflict.syncIndexes(),
    FreeDietPlan.syncIndexes(),
    Coach.syncIndexes(),
    CoachMonthlyCapacity.syncIndexes(),
    GogetfitPlan.syncIndexes(),
    Coupon.syncIndexes(),
    Faq.syncIndexes(),
    IntroVideo.syncIndexes(),
    EnrolledClient.syncIndexes(),
    Food.syncIndexes(),
    CartItem.syncIndexes(),
    Questionnaire.syncIndexes(),
    DietPlan.syncIndexes(),
    DailyUpdate.syncIndexes(),
    Streak.syncIndexes(),
    GoGetFitCoins.syncIndexes(),
    Post.syncIndexes(),
    PostLike.syncIndexes(),
    PostSave.syncIndexes(),
    BrandAmbassadorCoupon.syncIndexes(),
    BrandAmbassadorReferral.syncIndexes(),
    BrandAmbassadorActivity.syncIndexes(),
    BrandAmbassadorPayout.syncIndexes(),
    Announcement.syncIndexes(),
    AnnouncementUserState.syncIndexes(),
    AnnouncementEvent.syncIndexes(),
  ]);
};

export const clearTestDb = async () => {
  await Promise.all([
    User.deleteMany({}),
    Otp.deleteMany({}),
    OtpLimit.deleteMany({}),
    MigrationConflict.deleteMany({}),
    FreeDietPlan.deleteMany({}),
    Coach.deleteMany({}),
    CoachMonthlyCapacity.deleteMany({}),
    GogetfitPlan.deleteMany({}),
    Coupon.deleteMany({}),
    Faq.deleteMany({}),
    Quote.deleteMany({}),
    IntroVideo.deleteMany({}),
    EnrolledClient.deleteMany({}),
    Food.deleteMany({}),
    CartItem.deleteMany({}),
    Questionnaire.deleteMany({}),
    BodyMetrics.deleteMany({}),
    DietPlan.deleteMany({}),
    FoodLog.deleteMany({}),
    DailyUpdate.deleteMany({}),
    Streak.deleteMany({}),
    GoGetFitCoins.deleteMany({}),
    WeeklyUpdate.deleteMany({}),
    Post.deleteMany({}),
    PostLike.deleteMany({}),
    PostSave.deleteMany({}),
    BrandAmbassadorCoupon.deleteMany({}),
    BrandAmbassadorReferral.deleteMany({}),
    BrandAmbassadorSequence.deleteMany({}),
    BrandAmbassadorActivity.deleteMany({}),
    BrandAmbassadorPayout.deleteMany({}),
    UserActivityDay.deleteMany({}),
    Announcement.deleteMany({}),
    AnnouncementUserState.deleteMany({}),
    AnnouncementEvent.deleteMany({}),
  ]);
};

/**
 * Enrollment fields of a plan the coach started and that is active on every
 * day the tests use - Intake food logs and meal photos need one.
 */
export const ACTIVE_PLAN = {
  hasStarted: true,
  startDate: new Date('1999-12-31T18:30:00.000Z'), // 2000-01-01 IST
  endDate: new Date('2099-12-30T18:30:00.000Z'), // 2099-12-31 IST
};

/** [user] with an active coaching plan (a bare enrollment, see ACTIVE_PLAN). */
export const seedActivePlan = (user, extra = {}) =>
  EnrolledClient.create({ userId: user._id, planId: new mongoose.Types.ObjectId(), ...ACTIVE_PLAN, ...extra });

export const disconnectTestDb = async () => {
  await mongoose.connection.close();
};

export const startTestServer = async () => {
  const server = http.createServer(app);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, resolve);
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const request = async (method, path, { body, token, headers: extra } = {}) => {
    const headers = { ...(extra ?? {}) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;

    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = text;
    }

    return { status: response.status, body: payload, headers: Object.fromEntries(response.headers) };
  };

  const close = () => new Promise((resolve) => server.close(resolve));

  return { baseUrl, request, close };
};

/**
 * Lets the next OTP request for [phoneNormalized] past the 60 s resend
 * cooldown (as if the minute had gone by). The daily count is untouched.
 */
export const skipOtpCooldown = (phoneNormalized) =>
  OtpLimit.updateOne(
    { _id: `phone:${phoneNormalized}` },
    { $set: { lastRequestAt: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
  );

/** Full login: request a code, read it from the debug response, verify it. */
export const login = async (request, phone) => {
  const requested = await request('POST', '/api/auth/request-otp', { body: { phone } });
  const otp = requested.body.data.devOtp;
  const verified = await request('POST', '/api/auth/verify-otp', { body: { phone, otp } });
  return { requested, verified, token: verified.body?.data?.token };
};
