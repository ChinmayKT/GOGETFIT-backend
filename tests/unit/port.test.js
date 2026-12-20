import assert from 'node:assert/strict';
import test from 'node:test';

import { resolvePort } from '../../src/config/env.js';

test('a numeric PORT is a TCP port number', () => {
  assert.equal(resolvePort('3000'), 3000);
  assert.equal(resolvePort(' 8080 '), 8080);
});

test('an unset or blank PORT falls back to 3000', () => {
  assert.equal(resolvePort(undefined), 3000);
  assert.equal(resolvePort(''), 3000);
  assert.equal(resolvePort('  '), 3000);
});

test('an iisnode named pipe is passed through unchanged', () => {
  const pipe = '\\\\.\\pipe\\4d8a3a52-1c5f-4f0e-9a3b-2b7c1a0e9f11';
  assert.equal(resolvePort(pipe), pipe);
});
