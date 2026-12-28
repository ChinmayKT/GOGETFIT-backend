import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_PAGE, PAGE_SIZE, pageMeta, pageParams } from '../../src/utils/pagination.js';

test('every page holds 25, whatever size the client asks for', () => {
  assert.equal(PAGE_SIZE, 25);
  for (const pageSize of [undefined, '', 'abc', 0, -3, 1, 10, 25, 50, 100, 1e9]) {
    assert.equal(pageParams({ pageSize }).pageSize, 25, `pageSize=${pageSize}`);
  }
  assert.equal(pageParams({ limit: 100 }).pageSize, 25);
});

test('page defaults to 1, is clamped to MAX_PAGE, and drives skip', () => {
  assert.deepEqual(pageParams({}), { page: 1, pageSize: 25, skip: 0 });
  assert.deepEqual(pageParams({ page: '3' }), { page: 3, pageSize: 25, skip: 50 });
  for (const page of ['0', '-1', '1.5', 'x', null]) assert.equal(pageParams({ page }).page, 1);
  assert.equal(pageParams({ page: 1e12 }).page, MAX_PAGE);
});

test('pageMeta reports hasMore and totalPages exactly', () => {
  assert.deepEqual(pageMeta(1, 25, 0), { page: 1, pageSize: 25, limit: 25, total: 0, totalPages: 1, hasMore: false });
  assert.equal(pageMeta(1, 25, 25).hasMore, false);
  assert.equal(pageMeta(1, 25, 26).hasMore, true);
  assert.equal(pageMeta(2, 25, 26).totalPages, 2);
  assert.equal(pageMeta(2, 25, 26).hasMore, false);
});
