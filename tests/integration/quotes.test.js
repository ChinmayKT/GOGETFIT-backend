import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import jwt from 'jsonwebtoken';

import Quote from '../../src/models/quote.model.js';
import User from '../../src/models/user.model.js';
import { loadQuotes } from '../../migration/loaders/quote.loader.js';
import { clearTestDb, connectTestDb, disconnectTestDb, startTestServer } from '../helpers/test-server.js';

/**
 * Quotes (the new home of legacy m_quote): imported once per legacy
 * quote_id, re-runnable without duplicates, and listed publicly
 * (GET /api/quotes, no login - as legacy GetQuotes).
 */
let server;
let adminToken;
let memberToken;

const tokenFor = (user) => jwt.sign({ sub: String(user._id), type: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const seedUser = (phone, roles, name) =>
  User.create({ phone: { raw: phone, normalized: phone }, profile: { name }, roles, status: 'active' });
const admin = (method, path, body, token = adminToken) =>
  server.request(method, `/api/admin/quotes${path}`, { token, ...(method === 'GET' ? {} : { body }) });
const publicTexts = async () => (await server.request('GET', '/api/quotes')).body.data.quotes.map((q) => q.text);

before(async () => {
  await connectTestDb();
  server = await startTestServer();
});

beforeEach(async () => {
  await clearTestDb();
  adminToken = tokenFor(await seedUser('918000000000', ['user', 'admin'], 'Asha Admin'));
  memberToken = tokenFor(await seedUser('918000000001', ['user', 'client'], 'Ravi Member'));
});

after(async () => {
  await server?.close();
  await disconnectTestDb();
});

test('the import is re-runnable: the same rows twice make one quote each', async () => {
  const rows = [
    { quote_id: 1, quote: 'There is no success without hardwork.' },
    { quote_id: 9, quote: 'If you are consistent, you are progressing.' },
    { quote_id: 10, quote: '  ' },
  ];
  const first = await loadQuotes(rows, { dryRun: false, source: 'gogetfit' });
  assert.equal(first.created, 2);
  assert.equal(first.failed.length, 1);
  const second = await loadQuotes(rows, { dryRun: false, source: 'gogetfit' });
  assert.equal(second.created, 0);
  assert.equal(second.unchanged, 2);
  assert.equal(await Quote.countDocuments(), 2);
});

test('GET /api/quotes: public, ONE random quote as a one-item list of { id, text }', async () => {
  await loadQuotes(
    [
      { quote_id: 9, quote: 'If you are consistent, you are progressing.' },
      { quote_id: 1, quote: 'There is no success without hardwork.' },
    ],
    { dryRun: false, source: 'gogetfit' },
  );
  const all = ['There is no success without hardwork.', 'If you are consistent, you are progressing.'];
  const seen = new Set();
  for (let i = 0; i < 20; i += 1) {
    const res = await server.request('GET', '/api/quotes');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.quotes.length, 1, 'never the whole collection');
    assert.deepEqual(Object.keys(res.body.data.quotes[0]).sort(), ['id', 'text']);
    assert.ok(all.includes(res.body.data.quotes[0].text));
    seen.add(res.body.data.quotes[0].text);
  }
  assert.equal(seen.size, 2, 'random: both quotes come up over 20 draws');
});

test('GET /api/quotes with none yet: an empty list, not an error', async () => {
  const res = await server.request('GET', '/api/quotes');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.quotes, []);
});

const legacyRows = [
  { quote_id: 1, quote: 'There is no success without hardwork.' },
  { quote_id: 9, quote: 'If you are consistent, you are progressing.' },
];

test('admin: lists every quote with its legacy id, searchable by text or id', async () => {
  await loadQuotes(legacyRows, { dryRun: false, source: 'gogetfit' });
  const all = await admin('GET', '');
  assert.equal(all.status, 200);
  assert.equal(all.body.data.total, 2);
  assert.deepEqual(all.body.data.quotes.map((q) => q.legacyQuoteId), [1, 9]);
  assert.ok(all.body.data.quotes.every((q) => q.createdAt && q.updatedAt));
  const byText = await admin('GET', '?search=CONSISTENT');
  assert.deepEqual(byText.body.data.quotes.map((q) => q.legacyQuoteId), [9]);
  const byLegacyId = await admin('GET', '?search=1');
  assert.ok(byLegacyId.body.data.quotes.some((q) => q.legacyQuoteId === 1));
  const id = all.body.data.quotes[0].id;
  const byMongoId = await admin('GET', `?search=${id}`);
  assert.deepEqual(byMongoId.body.data.quotes.map((q) => q.id), [id]);
});

test('admin: create, read, edit and delete - each reflected in the public API', async () => {
  const created = await admin('POST', '', { text: '  Show   up, every day.  ' });
  assert.equal(created.status, 201);
  const quote = created.body.data.quote;
  assert.equal(quote.text, 'Show up, every day.', 'trimmed, spaces collapsed');
  assert.equal(quote.legacyQuoteId, null);
  assert.equal(quote.updatedBy, 'Asha Admin');
  assert.deepEqual(await publicTexts(), ['Show up, every day.']);

  const read = await admin('GET', `/${quote.id}`);
  assert.equal(read.body.data.quote.text, 'Show up, every day.');

  const edited = await admin('PATCH', `/${quote.id}`, { text: 'Show up. Every day.' });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.data.quote.text, 'Show up. Every day.');
  assert.deepEqual(await publicTexts(), ['Show up. Every day.']);
  const viaPut = await admin('PUT', `/${quote.id}`, { text: 'Show up!' });
  assert.equal(viaPut.status, 200);

  const deleted = await admin('DELETE', `/${quote.id}`);
  assert.equal(deleted.status, 200);
  assert.deepEqual(await publicTexts(), []);
  assert.equal((await admin('GET', `/${quote.id}`)).status, 404);
  assert.equal((await admin('DELETE', `/${quote.id}`)).status, 404);
});

test('admin: editing a migrated quote keeps its legacy id', async () => {
  await loadQuotes(legacyRows, { dryRun: false, source: 'gogetfit' });
  const doc = await Quote.findOne({ 'legacy.quoteId': 9 }).lean();
  const res = await admin('PATCH', `/${doc._id}`, { text: 'Consistency is progress.' });
  assert.equal(res.body.data.quote.legacyQuoteId, 9);
  assert.equal((await Quote.findById(doc._id).lean()).legacy.quoteId, 9);
});

test('admin: empty, missing or too-long text is refused (400); duplicates (409)', async () => {
  for (const body of [{ text: '   ' }, {}, { text: 42 }, { text: 'x'.repeat(501) }]) {
    assert.equal((await admin('POST', '', body)).status, 400, JSON.stringify(body).slice(0, 40));
  }
  await admin('POST', '', { text: 'Say NO to defeat.' });
  const dup = await admin('POST', '', { text: 'say no   to DEFEAT.' });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'QUOTE_DUPLICATE');
  const other = (await admin('POST', '', { text: 'Never give up.' })).body.data.quote;
  assert.equal((await admin('PATCH', `/${other.id}`, { text: 'Say NO to defeat.' })).status, 409);
  // Saving a quote's own text again is not a duplicate of itself.
  assert.equal((await admin('PATCH', `/${other.id}`, { text: 'Never give up.' })).status, 200);
  assert.equal((await admin('PATCH', '/not-an-id', { text: 'x' })).status, 404);
});

test('only admins: no token 401, a member 403 - for every admin route', async () => {
  const q = (await admin('POST', '', { text: 'Keep going.' })).body.data.quote;
  const routes = [
    ['GET', ''],
    ['GET', `/${q.id}`],
    ['POST', ''],
    ['PATCH', `/${q.id}`],
    ['PUT', `/${q.id}`],
    ['DELETE', `/${q.id}`],
  ];
  for (const [method, path] of routes) {
    assert.equal((await admin(method, path, { text: 'Hacked' }, null)).status, 401, `${method} ${path}`);
    assert.equal((await admin(method, path, { text: 'Hacked' }, memberToken)).status, 403, `${method} ${path}`);
  }
  assert.deepEqual(await publicTexts(), ['Keep going.'], 'nothing changed');
  assert.equal((await server.request('POST', '/api/quotes', { body: { text: 'x' } })).status, 404, 'no public writes');
});
