/**
 * Logging verification: starts the REAL server (src/server.js) against the
 * integration-test database, drives real API calls, stops it with SIGINT, and
 * summarises the one daily log file it produced.
 *
 *   node scripts/logging-demo.mjs <log-dir>
 *
 * Uses TEST_DB_NAME (default gogetfit_test) on the configured cluster - never
 * the application database.
 */
import 'dotenv/config';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

const logDir = path.resolve(process.argv[2] ?? 'logging-demo-output');
const dbName = process.env.TEST_DB_NAME || 'gogetfit_test';
if (!dbName.endsWith('_test')) throw new Error('refusing a non-test database');
const testUri = process.env.MONGODB_URI.replace(/(mongodb(?:\+srv)?:\/\/[^/]+\/)([^?]*)/, `$1${dbName}`);
const PORT = 3999;
const base = `http://127.0.0.1:${PORT}`;
fs.rmSync(logDir, { recursive: true, force: true });

// Seed through plain collections (no app models in this process).
await mongoose.connect(testUri);
const db = mongoose.connection.db;
for (const c of ['users', 'coaches', 'gogetfitplans', 'cartitems', 'enrolledclients', 'authsessions', 'otps', 'otplimits', 'coachmonthlycapacities', 'gogetfitcoins']) {
  await db.collection(c).deleteMany({}).catch(() => {});
}
const now = new Date();
const memberId = new mongoose.Types.ObjectId();
const adminId = new mongoose.Types.ObjectId();
const coachUserId = new mongoose.Types.ObjectId();
await db.collection('users').insertMany([
  { _id: memberId, phone: { raw: '919876543210', normalized: '919876543210' }, profile: { name: 'Rahul Sharma' }, roles: ['user'], status: 'active', createdAt: now, updatedAt: now },
  { _id: adminId, phone: { raw: '918000000000', normalized: '918000000000' }, profile: { name: 'Admin' }, roles: ['user', 'admin'], status: 'active', createdAt: now, updatedAt: now },
  { _id: coachUserId, phone: { raw: '917000000001', normalized: '917000000001' }, profile: { name: 'Coach Prajwal' }, roles: ['user', 'coach'], status: 'active', createdAt: now, updatedAt: now },
]);
const coachId = (await db.collection('coaches').insertOne({ userId: coachUserId, profile: { level: 'LEVEL 1' }, status: 'active', createdAt: now, updatedAt: now })).insertedId;
const planId = (await db.collection('gogetfitplans').insertOne({ name: '12 WEEKS GOGETFIT PLAN', planType: 'Enrollment', coachLevel: 'LEVEL 1', durationWeeks: 12, personsAllowed: 1, pricing: { basePrice: 4999, reward: null }, status: 'active', createdAt: now, updatedAt: now })).insertedId;
await mongoose.disconnect();

const token = (id) => jwt.sign({ sub: String(id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const memberToken = token(memberId);
const adminToken = token(adminId);

const server = spawn(process.execPath, ['src/server.js'], {
  env: { ...process.env, PORT: String(PORT), MONGODB_URI: testUri, LOG_DIR: logDir, LOG_LEVEL: 'debug', LOG_CONSOLE: 'false', NODE_ENV: 'development', OTP_DEBUG: 'true', NODE_TEST_CONTEXT: '' },
  stdio: ['ignore', 'inherit', 'inherit'],
});

const call = async (method, p, { body, auth, raw, type } = {}) => {
  const headers = {};
  if (body !== undefined || raw !== undefined) headers['Content-Type'] = type ?? 'application/json';
  if (auth) headers.Authorization = `Bearer ${auth}`;
  headers['User-Agent'] = 'Dart/3.5 (dart:io) GOGETFIT-Android';
  const res = await fetch(`${base}${p}`, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, requestId: res.headers.get('x-request-id') };
};

for (let i = 0; i < 120; i += 1) {
  try {
    if ((await fetch(`${base}/health`)).ok) break;
  } catch { /* not up yet */ }
  await new Promise((r) => setTimeout(r, 500));
}

const steps = {};
const otpReq = await call('POST', '/api/auth/request-otp', { body: { phone: '9876500001' } });
steps.login = await call('POST', '/api/auth/verify-otp', { body: { phone: '9876500001', otp: otpReq.body?.data?.devOtp } });
steps.me = await call('GET', '/api/users/me', { auth: memberToken });
steps.badToken = await call('GET', '/api/users/me', { auth: 'invalid.token.value' });
steps.malformed = await call('POST', '/api/auth/request-otp', { raw: '{"phone": 98' });
// Three identical cart adds at once: the unique index refuses the duplicates (a real DB_ERROR).
const adds = await Promise.all([1, 2, 3].map(() => call('POST', '/api/users/me/cart', { auth: memberToken, body: { coachId: String(coachId), planId: String(planId) } })));
const added = adds.find((r) => r.status === 201);
steps.purchase = await call('POST', `/api/users/me/cart/${added?.body?.data?.item?.id}/purchase`, { auth: memberToken, body: { paymentReference: 'pay_demo_0001', paymentMethod: 'upi' } });
steps.youtube = await call('POST', '/api/admin/talks/preview', { auth: adminToken, body: { youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' } });
steps.forbidden = await call('GET', '/api/admin/users', { auth: memberToken });

server.kill('SIGINT');
await new Promise((r) => server.once('exit', r));

const files = fs.readdirSync(logDir).filter((f) => !f.startsWith('.'));
const entries = files.flatMap((f) => fs.readFileSync(path.join(logDir, f), 'utf8').split('\n')).filter(Boolean).map((l) => JSON.parse(l));
const counts = {};
for (const e of entries) counts[e.type] = (counts[e.type] ?? 0) + 1;
console.log(JSON.stringify({
  files,
  entries: entries.length,
  calls: Object.fromEntries(Object.entries(steps).map(([k, v]) => [k, { status: v.status, requestId: v.requestId }])),
  cartAddStatuses: adds.map((a) => a.status),
  counts,
}, null, 2));
