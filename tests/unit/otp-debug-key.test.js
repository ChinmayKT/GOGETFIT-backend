import assert from 'node:assert/strict';
import { test } from 'node:test';

import { otpDebugKeyMatches } from '../../src/utils/otp-debug-key.js';

test('otp debug key reveals the code only for an exact match of a configured key', () => {
  const key = 'k'.repeat(32);
  assert.equal(otpDebugKeyMatches(key, key), true);
  assert.equal(otpDebugKeyMatches(`${key}x`, key), false);
  assert.equal(otpDebugKeyMatches(undefined, key), false);
  assert.equal(otpDebugKeyMatches('', key), false);
  assert.equal(otpDebugKeyMatches('', ''), false);
  assert.equal(otpDebugKeyMatches(key, ''), false);
});
