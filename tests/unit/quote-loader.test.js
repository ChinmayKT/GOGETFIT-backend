import test from 'node:test';
import assert from 'node:assert/strict';

import { transformLegacyQuote } from '../../migration/loaders/quote.loader.js';

/** Legacy m_quote rows (quote_id, quote) -> the fields a migrated quote holds. */
test('a legacy row keeps its text (trimmed) and quote_id', () => {
  const t = transformLegacyQuote({ quote_id: 384, quote: 'A winner is just a loser who tried one more time. ' }, 'gogetfit');
  assert.equal(t.error, undefined);
  assert.deepEqual(t.fields, {
    text: 'A winner is just a loser who tried one more time.',
    legacy: { source: 'gogetfit', quoteId: 384 },
  });
});

test('blank, missing or too-long quotes and bad ids are reported, not written', () => {
  assert.equal(transformLegacyQuote({ quote_id: 2, quote: '   ' }).error, 'quote is empty');
  assert.equal(transformLegacyQuote({ quote_id: 3, quote: null }).error, 'quote is empty');
  assert.match(transformLegacyQuote({ quote_id: 4, quote: 'x'.repeat(501) }).error, /longer than 500/);
  assert.match(transformLegacyQuote({ quote_id: 0, quote: 'Hi' }).error, /positive integer/);
});
