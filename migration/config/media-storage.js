import path from 'node:path';

import env from '../../src/config/env.js';
import { getStorage } from '../../src/services/storage/index.js';
import { LocalStorageDriver } from '../../src/services/storage/local.driver.js';

/**
 * Opt-in mode for the two media migrations (food images, workout media) only:
 * `--relative-media-urls`.
 *
 * The normal path bakes STORAGE_PUBLIC_BASE_URL into every stored URL, which is
 * why production mode demands a public https base before it writes. In this
 * mode nothing host-specific is written at all:
 *
 *   url        "/uploads/foods/<foodId>/<sha>.png"   (root-relative)
 *   storageKey "foods/<foodId>/<sha>.png"            (POSIX, relative to the storage root)
 *
 * The bytes still go through the project's LocalStorageDriver into
 * STORAGE_LOCAL_ROOT, exactly where the running backend serves /uploads from.
 * A root-relative URL is resolved by the admin portal (resolveMediaUrl keeps the
 * /uploads/... path) and by the driver itself (toRelativePath finds the
 * /uploads/ marker), so replace/remove later work as for any other file.
 *
 * Nothing else changes: the production target, confirmation and read-only
 * source rails all still apply, and the app's own storage driver is untouched.
 */
export const RELATIVE_MEDIA_FLAG = '--relative-media-urls';

export const wantsRelativeMediaUrls = (argv = process.argv.slice(2)) => argv.includes(RELATIVE_MEDIA_FLAG);

/**
 * The app's local driver with an empty public base, and storage keys in POSIX
 * form. On Windows path.normalize would otherwise produce "foods\\<id>\\x.png";
 * the key is a storage identity, not an OS path, so it is kept identical to what
 * a Linux host (staging) writes.
 */
export class RelativeUrlLocalStorage extends LocalStorageDriver {
  constructor({ rootDirectory, publicPath }) {
    super({ rootDirectory, publicBaseUrl: '', publicPath });
  }

  keyFor(url) {
    const key = super.keyFor(url);
    return key === null ? null : key.split(path.sep).join('/');
  }
}

/** The storage a media migration writes through: the app's driver, or the relative-URL variant. */
export const migrationMediaStorage = ({ relative = false } = {}) => {
  if (!relative) return getStorage();
  if (env.storage.driver !== 'local') {
    throw new Error(`${RELATIVE_MEDIA_FLAG} needs STORAGE_DRIVER=local (got "${env.storage.driver}")`);
  }
  return new RelativeUrlLocalStorage({
    rootDirectory: path.resolve(env.storage.localRoot),
    publicPath: env.storage.publicPath,
  });
};

export default migrationMediaStorage;
