import test from 'node:test';
import assert from 'node:assert/strict';

import { compareForApp, isEligible, statusOf, statusQuery } from '../../src/utils/announcement-rules.js';
import {
  ANNOUNCEMENT_DEFAULTS,
  assertAnnouncement,
  isAppStoreUrl,
  isHttpsUrl,
  isPlayStoreUrl,
  parseAnnouncementBody,
  validateAnnouncementEvent,
  validateAnnouncementListQuery,
} from '../../src/validators/announcement.validator.js';

const NOW = new Date('2026-12-15T04:30:00.000Z'); // 10:00 IST
const H = 60 * 60 * 1000;
const at = (ms) => new Date(NOW.getTime() + ms);

// --- status -----------------------------------------------------------------------

test('statusOf derives draft / scheduled / active / paused / expired from state and window', () => {
  const win = { startsAt: at(-H), endsAt: at(H) };
  assert.equal(statusOf({ state: 'draft', ...win }, NOW), 'draft');
  assert.equal(statusOf({ state: 'published', ...win }, NOW), 'active');
  assert.equal(statusOf({ state: 'published', startsAt: at(H), endsAt: at(2 * H) }, NOW), 'scheduled');
  assert.equal(statusOf({ state: 'published', startsAt: at(-2 * H), endsAt: at(-H) }, NOW), 'expired');
  assert.equal(statusOf({ state: 'published', startsAt: at(-2 * H), endsAt: NOW }, NOW), 'expired', 'endsAt is exclusive');
  assert.equal(statusOf({ state: 'published', startsAt: NOW, endsAt: at(H) }, NOW), 'active', 'startsAt is inclusive');
  assert.equal(statusOf({ state: 'paused', ...win }, NOW), 'paused');
  assert.equal(statusOf({ state: 'paused', startsAt: at(-2 * H), endsAt: at(-H) }, NOW), 'expired');
});

test('statusQuery matches exactly what statusOf derives', () => {
  const docs = [
    { state: 'draft', startsAt: null, endsAt: null },
    { state: 'published', startsAt: at(-H), endsAt: at(H) },
    { state: 'published', startsAt: at(H), endsAt: at(2 * H) },
    { state: 'published', startsAt: at(-2 * H), endsAt: at(-H) },
    { state: 'paused', startsAt: at(-H), endsAt: at(H) },
    { state: 'paused', startsAt: at(-2 * H), endsAt: at(-H) },
  ];
  // A tiny evaluator for the operators statusQuery uses.
  const cmp = (v, cond) => {
    if (cond === null) return v == null;
    if (typeof cond === 'string') return v === cond;
    if (cond instanceof Date) return v?.getTime() === cond.getTime();
    return Object.entries(cond).every(([op, x]) => {
      if (op === '$in') return x.includes(v);
      if (v == null) return false;
      if (op === '$gt') return v > x;
      if (op === '$lte') return v <= x;
      throw new Error(op);
    });
  };
  const matches = (doc, q) =>
    Object.entries(q).every(([k, cond]) => (k === '$or' ? cond.some((sub) => matches(doc, sub)) : cmp(doc[k], cond)));
  for (const status of ['draft', 'scheduled', 'active', 'paused', 'expired']) {
    for (const doc of docs) assert.equal(matches(doc, statusQuery(status, NOW)), statusOf(doc, NOW) === status, `${status} vs ${JSON.stringify(doc)}`);
  }
});

// --- eligibility --------------------------------------------------------------------

const ann = (over = {}) => ({ frequency: 'oncePerUser', priority: 'normal', timezone: 'Asia/Kolkata', ...over });
const seen = (over = {}) => ({ firstSeenAt: at(-H), impressions: 1, lastSeenDay: '2026-12-15', lastSessionId: 's1', acknowledgedAt: null, ...over });

test('oncePerUser: only before the first impression', () => {
  assert.equal(isEligible(ann(), null, { now: NOW }), true);
  assert.equal(isEligible(ann(), seen(), { now: NOW }), false);
});

test('oncePerDay: once per calendar day in the announcement timezone', () => {
  const a = ann({ frequency: 'oncePerDay' });
  assert.equal(isEligible(a, seen({ lastSeenDay: '2026-12-15' }), { now: NOW }), false);
  assert.equal(isEligible(a, seen({ lastSeenDay: '2026-12-14' }), { now: NOW }), true);
  // 23:59 UTC on the 15th is already the 16th in India, still the 15th in New York.
  const late = new Date('2026-12-15T23:59:00.000Z');
  assert.equal(isEligible(a, seen({ lastSeenDay: '2026-12-15' }), { now: late }), true);
  assert.equal(isEligible(ann({ frequency: 'oncePerDay', timezone: 'America/New_York' }), seen({ lastSeenDay: '2026-12-15' }), { now: late }), false);
});

test('oncePerSession: again in a new session only; no sessionId = once', () => {
  const a = ann({ frequency: 'oncePerSession' });
  assert.equal(isEligible(a, seen({ lastSessionId: 's1' }), { now: NOW, sessionId: 's1' }), false);
  assert.equal(isEligible(a, seen({ lastSessionId: 's1' }), { now: NOW, sessionId: 's2' }), true);
  assert.equal(isEligible(a, seen(), { now: NOW }), false);
  assert.equal(isEligible(a, null, { now: NOW }), true);
});

test('everyOpen always (normal), untilAcknowledged until a tap', () => {
  assert.equal(isEligible(ann({ frequency: 'everyOpen' }), seen({ acknowledgedAt: NOW }), { now: NOW }), true);
  assert.equal(isEligible(ann({ frequency: 'everyOpen', priority: 'important' }), seen({ acknowledgedAt: NOW }), { now: NOW }), false);
  assert.equal(isEligible(ann({ frequency: 'untilAcknowledged' }), seen(), { now: NOW }), true);
  assert.equal(isEligible(ann({ frequency: 'untilAcknowledged' }), seen({ acknowledgedAt: NOW, lastSeenDay: '2026-12-01', lastSessionId: 'old' }), { now: NOW, sessionId: 's2' }), false);
  // A close (X) only, never acknowledged: keeps coming back, even in the same session and day.
  assert.equal(isEligible(ann({ frequency: 'untilAcknowledged' }), seen({ dismissedAt: NOW }), { now: NOW, sessionId: 's1' }), true);
});

// DEF-ANN-001: a button tap (acknowledgement) must not end oncePerDay / oncePerSession for good.
test('DEF-ANN-001 oncePerDay: an acknowledgement ends it for that day only', () => {
  const a = ann({ frequency: 'oncePerDay' });
  const tapped = (day) => seen({ lastSeenDay: day, acknowledgedAt: at(-H) });
  assert.equal(isEligible(a, tapped('2026-12-15'), { now: NOW }), false, 'same day after a tap');
  assert.equal(isEligible(a, tapped('2026-12-14'), { now: NOW }), true, 'next day after a tap');
  // Day boundary in the announcement timezone: 18:29Z = 23:59 IST (15th), 18:31Z = 00:01 IST (16th).
  assert.equal(isEligible(a, tapped('2026-12-15'), { now: new Date('2026-12-15T18:29:00.000Z') }), false);
  assert.equal(isEligible(a, tapped('2026-12-15'), { now: new Date('2026-12-15T18:31:00.000Z') }), true);
  // A tap recorded with no impression (e.g. the impression was lost offline) still uses up the day.
  assert.equal(isEligible(a, { lastSeenDay: '2026-12-15', acknowledgedAt: NOW, impressions: 0 }, { now: NOW }), false);
  assert.equal(isEligible(a, null, { now: NOW }), true);
});

test('DEF-ANN-001 oncePerSession: an acknowledgement ends it for that session only', () => {
  const a = ann({ frequency: 'oncePerSession' });
  const tapped = seen({ lastSessionId: 's1', acknowledgedAt: at(-H) });
  assert.equal(isEligible(a, tapped, { now: NOW, sessionId: 's1' }), false, 'same session after a tap');
  assert.equal(isEligible(a, tapped, { now: NOW, sessionId: 's2' }), true, 'next session after a tap');
  assert.equal(isEligible(a, seen({ lastSessionId: 's1', dismissedAt: NOW }), { now: NOW, sessionId: 's2' }), true, 'next session after a close');
  assert.equal(isEligible(a, { lastSessionId: 's1', acknowledgedAt: NOW, impressions: 0 }, { now: NOW, sessionId: 's1' }), false, 'tap without impression');
  // No sessionId: behaves like oncePerUser, acknowledgement included.
  assert.equal(isEligible(a, { acknowledgedAt: NOW, impressions: 0 }, { now: NOW }), false);
});

test('DEF-ANN-001 oncePerUser: never again after an impression or an acknowledgement', () => {
  assert.equal(isEligible(ann(), { acknowledgedAt: NOW, impressions: 0 }, { now: NOW, sessionId: 's9' }), false);
  assert.equal(isEligible(ann(), seen({ lastSeenDay: '2026-01-01', lastSessionId: 'old' }), { now: NOW, sessionId: 's9' }), false);
});

test('important / critical keep showing until acknowledged, whatever the frequency', () => {
  for (const frequency of ['oncePerUser', 'oncePerDay', 'oncePerSession']) {
    for (const priority of ['important', 'critical']) {
      assert.equal(isEligible(ann({ frequency, priority }), seen(), { now: NOW, sessionId: 's1' }), true, `${frequency}/${priority}`);
      assert.equal(isEligible(ann({ frequency, priority }), seen({ acknowledgedAt: NOW }), { now: NOW, sessionId: 's2' }), false);
    }
  }
});

test('app order: critical > important > normal, then latest start', () => {
  const list = [
    { _id: 'a', priority: 'normal', startsAt: at(-H) },
    { _id: 'b', priority: 'critical', startsAt: at(-3 * H) },
    { _id: 'c', priority: 'important', startsAt: at(-2 * H) },
    { _id: 'd', priority: 'normal', startsAt: at(-H / 2) },
  ];
  assert.deepEqual(list.sort(compareForApp).map((x) => x._id), ['b', 'c', 'd', 'a']);
});

// --- validation ---------------------------------------------------------------------

const full = (over = {}) => ({
  ...structuredClone(ANNOUNCEMENT_DEFAULTS),
  name: 'N',
  type: 'feature',
  badgeLabel: 'New',
  title: 'T',
  message: 'M',
  primaryText: 'OK',
  startsAt: at(-H),
  endsAt: at(H),
  ...over,
});
const rejects = (fn, re) => assert.throws(fn, (e) => e.statusCode === 400 && re.test(e.message));

test('URL helpers: https only, store hosts', () => {
  assert.equal(isHttpsUrl('https://gogetfit.in/x'), true);
  assert.equal(isHttpsUrl('http://gogetfit.in'), false);
  assert.equal(isHttpsUrl('javascript:alert(1)'), false);
  assert.equal(isHttpsUrl('https://u:p@x.com'), false);
  assert.equal(isAppStoreUrl('https://apps.apple.com/in/app/id1'), true);
  assert.equal(isAppStoreUrl('https://evil.com/apps.apple.com'), false);
  assert.equal(isPlayStoreUrl('https://play.google.com/store/apps/details?id=x'), true);
  assert.equal(isPlayStoreUrl('https://play.google.com/books'), false);
});

test('action matrix is enforced even for drafts', () => {
  rejects(() => assertAnnouncement(full({ type: 'update', primaryAction: { type: 'dismiss' }, state: 'draft' }), { now: NOW }), /primary button/);
  rejects(
    () => assertAnnouncement(full({ type: 'maintenance', buttonLayout: 'two', secondaryAction: { type: 'dismiss' }, state: 'draft' }), { now: NOW }),
    /secondary button/,
  );
  const one = assertAnnouncement(full({ type: 'maintenance', secondaryText: 'x', secondaryAction: { type: 'website', target: 'https://a.b' } }), { now: NOW });
  assert.deepEqual(one.secondaryAction, { type: 'none', target: '', altTarget: '', targetId: null }, 'one button: secondary normalized');
  assert.equal(one.secondaryText, '');
});

test('drafts may leave targets empty; non-empty must be valid; publish needs them', () => {
  const draft = (action) => full({ type: 'offer', primaryAction: action, state: 'draft' });
  assert.doesNotThrow(() => assertAnnouncement(draft({ type: 'offerScreen', target: '' }), { now: NOW }));
  rejects(() => assertAnnouncement(draft({ type: 'offerScreen', target: 'nowhere' }), { now: NOW }), /offerScreen|target must be/);
  rejects(() => assertAnnouncement(draft({ type: 'website', target: 'http://x.com' }), { now: NOW }), /https/);
  rejects(() => assertAnnouncement({ ...draft({ type: 'website', target: '' }), state: 'published' }, { now: NOW }), /website URL/);
  rejects(
    () => assertAnnouncement(full({ primaryAction: { type: 'appScreen', target: 'coachProfile' }, state: 'published' }), { now: NOW }),
    /targetId is required/,
  );
  rejects(
    () => assertAnnouncement(full({ primaryAction: { type: 'appScreen', target: 'results', targetId: '64b000000000000000000001' } }), { now: NOW }),
    /not used/,
  );
});

test('store links follow the audience; the unused one is saved empty', () => {
  const upd = (audience, target, altTarget) =>
    full({ type: 'update', audience, primaryAction: { type: 'storeByPlatform', target, altTarget }, state: 'published' });
  const ios = 'https://apps.apple.com/app/id1';
  const play = 'https://play.google.com/store/apps/details?id=x';
  assert.doesNotThrow(() => assertAnnouncement(upd('all', ios, play), { now: NOW }));
  rejects(() => assertAnnouncement(upd('all', ios, ''), { now: NOW }), /Play Store/);
  assert.equal(assertAnnouncement(upd('android', ios, play), { now: NOW }).primaryAction.target, '');
  assert.equal(assertAnnouncement(upd('ios', ios, play), { now: NOW }).primaryAction.altTarget, '');
  rejects(() => assertAnnouncement(upd('ios', 'https://example.com/x', ''), { now: NOW }), /App Store/);
});

test('dates, publish completeness and offer + critical', () => {
  rejects(() => assertAnnouncement(full({ endsAt: at(-2 * H) }), { now: NOW }), /after startsAt/);
  rejects(() => assertAnnouncement(full({ state: 'published', title: '' }), { now: NOW }), /title is required/);
  rejects(() => assertAnnouncement(full({ state: 'published', endsAt: null }), { now: NOW }), /endsAt is required/);
  rejects(() => assertAnnouncement(full({ state: 'published', startsAt: at(-3 * H), endsAt: at(-H) }), { now: NOW, rejectEnded: true }), /passed/);
  rejects(() => assertAnnouncement(full({ type: 'offer', priority: 'critical', primaryAction: { type: 'offerScreen', target: 'allCoaches' } }), { now: NOW }), /offer cannot be critical/);
  assert.doesNotThrow(() => assertAnnouncement(full({ state: 'draft', badgeLabel: '', startsAt: null, endsAt: null }), { now: NOW }));
});

test('body parsing: unknown fields, lengths, enums, timezone, ISO dates', () => {
  rejects(() => parseAnnouncementBody({ name: 'x', imageUrl: 'y' }, { create: true }), /Unknown field/);
  rejects(() => parseAnnouncementBody({ name: 'x'.repeat(81) }, { create: true }), /name must be at most 80/);
  rejects(() => parseAnnouncementBody({ name: 'x', title: 'x'.repeat(61) }, { create: true }), /title/);
  rejects(() => parseAnnouncementBody({ name: 'x', timezone: 'Asia/Tokyo' }, { create: true }), /timezone/);
  rejects(() => parseAnnouncementBody({ name: 'x', startsAt: '2026-12-01' }, { create: true }), /ISO-8601/);
  rejects(() => parseAnnouncementBody({ name: 'x', state: 'paused' }, { create: true }), /state/);
  rejects(() => parseAnnouncementBody({ title: 'x' }, { create: true }), /name is required/);
  rejects(() => parseAnnouncementBody({ name: 'x', primaryAction: { type: 'dismiss', url: 'x' } }, { create: true }), /Unknown field/);
  assert.equal(parseAnnouncementBody({ name: '  Hi  ' }, { create: true }).name, 'Hi');
  assert.equal(parseAnnouncementBody({ startsAt: '2026-12-01T10:00:00Z' }).startsAt.toISOString(), '2026-12-01T10:00:00.000Z');
});

test('list query and event body validation', () => {
  assert.deepEqual(validateAnnouncementListQuery({ status: 'active', platform: 'ios', date: '2026-12-15', page: '2' }), {
    search: '', type: '', status: 'active', priority: '', audience: '', platform: 'ios', date: '2026-12-15', page: 2, pageSize: 25,
  });
  assert.equal(validateAnnouncementListQuery({ pageSize: '500' }).pageSize, 25, 'oversized is clamped, not refused');
  rejects(() => validateAnnouncementListQuery({ pageSize: 'abc' }), /pageSize/);
  rejects(() => validateAnnouncementListQuery({ status: 'live' }), /status/);
  rejects(() => validateAnnouncementListQuery({ date: '2026-02-30' }), /date/);
  rejects(() => validateAnnouncementEvent({ eventId: 'x', type: 'impression', sessionId: crypto.randomUUID() }), /eventId/);
  rejects(() => validateAnnouncementEvent({ eventId: crypto.randomUUID(), type: 'view', sessionId: crypto.randomUUID() }), /type/);
  // Popups close only with a button: a dismissal is refused, every button event accepted.
  rejects(() => validateAnnouncementEvent({ eventId: crypto.randomUUID(), type: 'dismiss', sessionId: crypto.randomUUID() }), /close only with a button/);
  for (const type of ['impression', 'primaryClick', 'secondaryClick', 'acknowledge', 'navigationFailed']) {
    assert.equal(validateAnnouncementEvent({ eventId: crypto.randomUUID(), type, sessionId: crypto.randomUUID() }).type, type);
  }
});
