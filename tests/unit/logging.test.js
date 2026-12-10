import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  REDACTED,
  closeLogging,
  configureLogging,
  limitSize,
  log,
  runJob,
  runWithContext,
  sanitize,
  serializeError,
  shapeOf,
  sweepLogDirectory,
  traced,
  bodyPolicyFor,
} from '../../src/logging/index.js';

const tmpDirs = [];
const tmp = (label) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ggf-log-${label}-`));
  tmpDirs.push(dir);
  return dir;
};
after(async () => {
  await closeLogging();
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const localDay = (d = new Date()) => {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const readEntries = (dir) =>
  fs
    .readdirSync(dir)
    .filter((f) => /^gogetfit-.*\.log(\.\d+)?$/.test(f))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n'))
    .filter(Boolean)
    .map((line) => JSON.parse(line));

// --- sanitisation -----------------------------------------------------------

test('secrets are redacted at any depth; normal fields are kept', () => {
  const out = sanitize({
    phone: '919876543210',
    otp: '123456',
    password: 'hunter2',
    nested: { accessToken: 'abc', refresh_token: 'def', Authorization: 'Bearer x', apiKey: 'k', couponCode: 'SAVE10' },
    card: { cardNumber: '4111111111111111', cvv: '123' },
    list: [{ token: 't1' }, { name: 'ok' }],
  });
  assert.equal(out.phone, '919876543210');
  assert.equal(out.otp, REDACTED);
  assert.equal(out.password, REDACTED);
  assert.equal(out.nested.accessToken, REDACTED);
  assert.equal(out.nested.refresh_token, REDACTED);
  assert.equal(out.nested.Authorization, REDACTED);
  assert.equal(out.nested.apiKey, REDACTED);
  assert.equal(out.nested.couponCode, 'SAVE10');
  assert.equal(out.card, REDACTED);
  assert.equal(out.list[0].token, REDACTED);
  assert.equal(out.list[1].name, 'ok');
});

test('health objects are reduced to shape only', () => {
  const out = sanitize({ fitnessProfile: { weight: 82, height: 175, goal: 'fat loss' }, name: 'Rahul' });
  assert.deepEqual(out.fitnessProfile, { _shapeOnly: true, shape: { weight: 'number', height: 'number', goal: 'string' } });
  assert.equal(out.name, 'Rahul');
  assert.equal(JSON.stringify(out).includes('82'), false);
});

test('health endpoints log request and response as shape', () => {
  assert.deepEqual(bodyPolicyFor('/api/users/me/daily-updates/2026-12-09'), { request: 'shape', response: 'shape' });
  assert.deepEqual(bodyPolicyFor('/api/users/me/enrollments/abc/body-metrics'), { request: 'shape', response: 'shape' });
  assert.deepEqual(bodyPolicyFor('/api/users/me'), { request: 'full', response: 'shape' });
  assert.deepEqual(bodyPolicyFor('/api/users/me/cart'), { request: 'full', response: 'full' });
  assert.deepEqual(shapeOf({ a: [1, 2], b: { c: 'x' } }), { a: { 'array(2)': 'number' }, b: { c: 'string' } });
});

test('circular structures, binary, dates, bigint and long strings are safe', () => {
  const a = { name: 'loop' };
  a.self = a;
  const out = sanitize({ a, buf: Buffer.alloc(2048), when: new Date('2026-12-09T00:00:00Z'), big: 10n, long: 'x'.repeat(5000) }, { maxString: 100 });
  assert.equal(out.a.self, '[Circular]');
  assert.deepEqual(out.buf, { _binary: true, bytes: 2048 });
  assert.equal(out.when, '2026-12-09T00:00:00.000Z');
  assert.equal(out.big, '10');
  assert.ok(out.long.startsWith('x'.repeat(100)));
  assert.match(out.long, /truncated 4900 chars/);
});

test('oversized payloads are truncated and marked', () => {
  const big = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, 'v'.repeat(900)]));
  const out = limitSize(big, 4096);
  assert.equal(out._truncated, true);
  assert.ok(out.originalBytes > 4096);
  assert.equal(out.preview.length, 4096);
  assert.deepEqual(limitSize({ small: 1 }, 4096), { small: 1 });
});

test('errors keep name, message, code, stack and cause', () => {
  const root = new Error('socket hang up');
  const err = new Error('Plan update failed', { cause: root });
  err.code = 'E_PLAN';
  const s = serializeError(err);
  assert.equal(s.message, 'Plan update failed');
  assert.equal(s.code, 'E_PLAN');
  assert.match(s.stack, /Plan update failed/);
  assert.equal(s.cause.message, 'socket hang up');
});

// --- engine / daily file ----------------------------------------------------

test('a missing log directory is created and today\'s file holds JSON lines', async () => {
  const dir = path.join(tmp('create'), 'nested', 'Logs');
  await configureLogging({ toFile: true, dir, console: false, level: 'debug' });
  log('info', 'TEST_ENTRY', { hello: 'world', otp: '999999' });
  log('debug', 'TEST_DEBUG', { n: 1 });
  await closeLogging();
  const file = path.join(dir, `gogetfit-${localDay()}.log`);
  assert.ok(fs.existsSync(file), 'daily file created');
  const entries = readEntries(dir);
  const entry = entries.find((e) => e.type === 'TEST_ENTRY');
  assert.equal(entry.level, 'INFO');
  assert.equal(entry.hello, 'world');
  assert.equal(entry.otp, REDACTED);
  assert.ok(entry.timestamp);
  assert.ok(entries.find((e) => e.type === 'TEST_DEBUG'));
  // Only the one combined daily file (plus the rotator's audit file).
  assert.deepEqual(fs.readdirSync(dir).filter((f) => !f.startsWith('.')), [`gogetfit-${localDay()}.log`]);
});

test('levels below the configured level are not written', async () => {
  const dir = tmp('level');
  await configureLogging({ toFile: true, dir, console: false, level: 'warn' });
  log('info', 'NOT_WRITTEN');
  log('warn', 'WRITTEN');
  log('fatal', 'ALSO_WRITTEN');
  await closeLogging();
  const types = readEntries(dir).map((e) => e.type);
  assert.deepEqual(types, ['WRITTEN', 'ALSO_WRITTEN']);
});

test('an unwritable log directory never throws: the app carries on without the file', async () => {
  const base = tmp('perm');
  const blocker = path.join(base, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  const stderr = process.stderr.write;
  process.stderr.write = () => true;
  try {
    await configureLogging({ toFile: true, dir: path.join(blocker, 'Logs'), console: false });
    assert.doesNotThrow(() => log('error', 'STILL_FINE', { a: 1 }));
  } finally {
    process.stderr.write = stderr;
  }
  await closeLogging();

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const readOnly = path.join(base, 'read-only');
    fs.mkdirSync(readOnly, { mode: 0o500 });
    process.stderr.write = () => true;
    try {
      await configureLogging({ toFile: true, dir: readOnly, console: false });
      assert.doesNotThrow(() => log('info', 'NO_PERMISSION'));
    } finally {
      process.stderr.write = stderr;
      fs.chmodSync(readOnly, 0o700);
    }
    await closeLogging();
  }
});

test('concurrent writers produce complete, separate JSON lines', async () => {
  const dir = tmp('concurrent');
  await configureLogging({ toFile: true, dir, console: false });
  await Promise.all(
    Array.from({ length: 200 }, (_, i) =>
      runWithContext({ requestId: `req_concurrent_${i}` }, async () => {
        await new Promise((r) => setImmediate(r));
        log('info', 'CONCURRENT', { i, payload: 'p'.repeat(500) });
      }),
    ),
  );
  await closeLogging();
  const entries = readEntries(dir).filter((e) => e.type === 'CONCURRENT');
  assert.equal(entries.length, 200);
  for (const e of entries) assert.equal(e.requestId, `req_concurrent_${e.i}`);
});

test('a day\'s file rolls over to .1 past the size limit (same daily series)', async () => {
  const dir = tmp('rotate');
  await configureLogging({ toFile: true, dir, console: false, maxFileSize: '1k' });
  for (let i = 0; i < 40; i += 1) log('info', 'FILL', { i, pad: 'z'.repeat(200) });
  await closeLogging();
  const files = fs.readdirSync(dir).filter((f) => f.startsWith('gogetfit-'));
  assert.ok(files.length > 1, `rolled over: ${files.join(', ')}`);
  for (const f of files) assert.match(f, new RegExp(`^gogetfit-${localDay()}\\.log(\\.\\d+)?$`));
  assert.equal(readEntries(dir).filter((e) => e.type === 'FILL').length, 40);
});

// --- retention --------------------------------------------------------------

test('retention: past days are gzipped, expired days deleted, today never touched', async () => {
  const dir = tmp('retention');
  const now = new Date('2026-12-09T10:00:00');
  const write = (name, body = 'x\n') => fs.writeFileSync(path.join(dir, name), body);
  write('gogetfit-2026-12-09.log', '{"today":true}\n');
  write('gogetfit-2026-12-08.log', '{"yesterday":true}\n');
  write('gogetfit-2026-11-01.log.gz');
  write('gogetfit-2026-08-01.log');
  write('gogetfit-2026-08-01.log.gz');
  write('unrelated.txt');

  const r = await sweepLogDirectory({ dir, retentionDays: 90, compressAfterDays: 1, now });
  assert.deepEqual(r.compressed, ['gogetfit-2026-12-08.log']);
  assert.deepEqual(r.deleted.sort(), ['gogetfit-2026-08-01.log', 'gogetfit-2026-08-01.log.gz']);
  const names = fs.readdirSync(dir).sort();
  assert.deepEqual(names, ['gogetfit-2026-11-01.log.gz', 'gogetfit-2026-12-08.log.gz', 'gogetfit-2026-12-09.log', 'unrelated.txt']);
  assert.equal(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'gogetfit-2026-12-08.log.gz'))).toString(), '{"yesterday":true}\n');
  assert.equal(fs.readFileSync(path.join(dir, 'gogetfit-2026-12-09.log'), 'utf8'), '{"today":true}\n');
});

test('retention: the size cap removes the oldest archives first, never today', async () => {
  const dir = tmp('cap');
  const now = new Date('2026-12-09T10:00:00');
  const mb = Buffer.alloc(1024 * 1024 * 30, 1);
  fs.writeFileSync(path.join(dir, 'gogetfit-2026-12-09.log'), mb);
  fs.writeFileSync(path.join(dir, 'gogetfit-2026-12-01.log.gz'), mb);
  fs.writeFileSync(path.join(dir, 'gogetfit-2026-12-05.log.gz'), mb);
  const r = await sweepLogDirectory({ dir, retentionDays: 90, maxTotalMb: 70, now });
  assert.deepEqual(r.deleted, ['gogetfit-2026-12-01.log.gz']);
  assert.ok(fs.existsSync(path.join(dir, 'gogetfit-2026-12-09.log')));
  assert.ok(fs.existsSync(path.join(dir, 'gogetfit-2026-12-05.log.gz')));
});

test('a missing directory is not an error for the sweep', async () => {
  const r = await sweepLogDirectory({ dir: path.join(os.tmpdir(), 'ggf-no-such-dir-xyz'), retentionDays: 90 });
  assert.deepEqual(r.errors, []);
});

// --- tracing and jobs ---------------------------------------------------------

test('traced operations log start, completion and failure with the request id', async () => {
  const dir = tmp('traced');
  await configureLogging({ toFile: true, dir, console: false });
  const ok = traced('demo.renew', async (id) => ({ id }), { event: 'PLAN_RENEWAL', describe: (id) => ({ enrollmentId: id }) });
  const bad = traced('demo.update', async () => {
    throw new Error('Database operation failed');
  });
  await runWithContext({ requestId: 'req_traced_1' }, async () => {
    await ok('e1');
    await assert.rejects(bad(), /Database operation failed/);
  });
  await closeLogging();
  const entries = readEntries(dir).filter((e) => e.requestId === 'req_traced_1');
  assert.deepEqual(entries.map((e) => e.type), ['PLAN_RENEWAL_STARTED', 'PLAN_RENEWAL_COMPLETED', 'SERVICE_STARTED', 'SERVICE_FAILED']);
  assert.equal(entries[1].ids.enrollmentId, 'e1');
  assert.ok(entries[1].durationMs >= 0);
  assert.equal(entries[3].level, 'ERROR');
  assert.match(entries[3].error.stack, /Database operation failed/);
});

test('background jobs get their own id and keep the originating request id', async () => {
  const dir = tmp('job');
  await configureLogging({ toFile: true, dir, console: false });
  await runWithContext({ requestId: 'req_origin_1' }, async () => {
    await runJob('DEMO_JOB', async () => ({ processed: 7 }));
    await runJob('DEMO_FAIL', async () => {
      throw new Error('job broke');
    });
  });
  await closeLogging();
  const entries = readEntries(dir).filter((e) => e.type.startsWith('JOB_'));
  assert.deepEqual(entries.map((e) => e.type), ['JOB_STARTED', 'JOB_COMPLETED', 'JOB_STARTED', 'JOB_FAILED']);
  for (const e of entries) {
    assert.match(e.jobId, /^job_/);
    assert.equal(e.originRequestId, 'req_origin_1');
    assert.equal(e.requestId, undefined);
  }
  assert.equal(entries[1].recordsProcessed, 7);
  assert.notEqual(entries[0].jobId, entries[2].jobId);
  assert.match(entries[3].error.stack, /job broke/);
});
