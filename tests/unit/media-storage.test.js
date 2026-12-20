import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { RELATIVE_MEDIA_FLAG, RelativeUrlLocalStorage, wantsRelativeMediaUrls } from '../../migration/config/media-storage.js';
import { assertProductionMediaStorage } from '../../migration/config/production-target.js';

const prodEnv = (overrides = {}) => ({
  MIGRATION_TARGET: 'production',
  NODE_ENV: 'production',
  STORAGE_DRIVER: 'local',
  STORAGE_PUBLIC_BASE_URL: 'http://10.0.2.2:3000',
  MIGRATION_MEDIA_ON_PRODUCTION_HOST: 'true',
  ...overrides,
});

test('the relative-media flag is opt-in and read from argv', () => {
  assert.equal(wantsRelativeMediaUrls([]), false);
  assert.equal(wantsRelativeMediaUrls(['--apply', RELATIVE_MEDIA_FLAG]), true);
});

test('without the flag the production media guard is unchanged: a non-https base still blocks --apply', () => {
  assert.throws(() => assertProductionMediaStorage(prodEnv(), ['--apply']), /not https/);
});

test('with the flag the public-URL checks are skipped, nothing else', () => {
  assert.deepEqual(assertProductionMediaStorage(prodEnv(), ['--apply', RELATIVE_MEDIA_FLAG]), []);
  // The production-host rail still applies.
  assert.throws(
    () => assertProductionMediaStorage(prodEnv({ MIGRATION_MEDIA_ON_PRODUCTION_HOST: undefined }), ['--apply', RELATIVE_MEDIA_FLAG]),
    /MIGRATION_MEDIA_ON_PRODUCTION_HOST/,
  );
  // And only the local driver can be used with it.
  assert.throws(
    () => assertProductionMediaStorage(prodEnv({ STORAGE_DRIVER: 's3' }), ['--apply', RELATIVE_MEDIA_FLAG]),
    /needs STORAGE_DRIVER=local/,
  );
});

test('relative storage writes the file and returns a root-relative URL and a POSIX key', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'media-storage-'));
  try {
    const storage = new RelativeUrlLocalStorage({ rootDirectory: root, publicPath: '/uploads' });
    const url = await storage.save(Buffer.from('hello'), { folder: 'foods/abc123', extension: 'png' });

    assert.match(url, /^\/uploads\/foods\/abc123\/[0-9a-f]{32}\.png$/);
    const key = storage.keyFor(url);
    assert.equal(key, url.slice('/uploads/'.length));
    assert.ok(!key.includes('\\'), 'storage key uses forward slashes on every OS');
    assert.equal(await storage.exists(key), true);
    assert.equal((await fs.readFile(path.join(root, key))).toString(), 'hello');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
