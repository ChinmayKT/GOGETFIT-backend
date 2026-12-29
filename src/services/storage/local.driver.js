import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import logger from '../../config/logger.js';
import { log, serializeError } from '../../logging/index.js';

/**
 * Stores uploads on the local filesystem and serves them as static files.
 *
 * This is the development driver and the only one the project has: the
 * repository contains no object-storage integration, so nothing cloud-specific
 * is invented here. Swapping in S3/GCS means writing another module with this
 * same `save`/`remove` shape and selecting it in `index.js` - no caller
 * changes.
 */
export class LocalStorageDriver {
  constructor({ rootDirectory, publicBaseUrl, publicPath = '/uploads' }) {
    this.rootDirectory = rootDirectory;
    this.publicBaseUrl = publicBaseUrl.replace(/\/$/, '');
    this.publicPath = publicPath;
  }

  /**
   * Writes [buffer] under [folder] and returns its public URL.
   *
   * The filename is derived from the content hash, so a given image always
   * lands at the same immutable URL and a changed image always gets a new one.
   * That is what lets clients cache avatars without any cache-busting query
   * string. Nothing from the client's filename is used.
   */
  async save(buffer, { folder, extension }) {
    const digest = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 32);
    const safeFolder = folder.replace(/[^a-z0-9/_-]/gi, '');
    const fileName = `${digest}.${extension}`;

    const directory = path.join(this.rootDirectory, safeFolder);
    await fs.mkdir(directory, { recursive: true });
    const started = process.hrtime.bigint();
    try {
      await fs.writeFile(path.join(directory, fileName), buffer);
    } catch (error) {
      log('error', 'FILE_STORE_FAILED', { file: { folder: safeFolder, name: fileName, bytes: buffer.length }, error: serializeError(error) });
      throw error;
    }
    log('info', 'FILE_STORED', {
      file: { folder: safeFolder, name: fileName, bytes: buffer.length, driver: 'local' },
      durationMs: Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10,
    });

    return `${this.publicBaseUrl}${this.publicPath}/${safeFolder}/${fileName}`;
  }

  async remove(url) {
    const relative = this.toRelativePath(url);
    if (!relative) return false;

    try {
      await fs.unlink(path.join(this.rootDirectory, relative));
      log('info', 'FILE_REMOVED', { file: { path: relative, driver: 'local' } });
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        logger.warn(`Could not delete stored file ${relative}: ${error.message}`);
      }
      return false;
    }
  }

  /**
   * Deletes everything stored under [folder] (e.g. "weekly-updates/<userId>"),
   * for account deletion. Refuses a top-level folder ("weekly-updates") or
   * anything outside the storage root, so one bad id can never wipe a whole
   * feature's files. A folder that does not exist is not an error; any other
   * failure throws, so the caller retries.
   */
  async removeFolder(folder) {
    const normalized = path.normalize(String(folder ?? '')).replace(/\/+$/, '');
    const segments = normalized.split('/').filter(Boolean);
    if (segments.length < 2 || normalized.startsWith('..') || path.isAbsolute(normalized) || segments.includes('..')) {
      throw new Error('removeFolder needs a folder at least two levels deep inside the storage root');
    }
    const target = path.join(this.rootDirectory, normalized);
    const existed = await fs.stat(target).then(() => true, () => false);
    await fs.rm(target, { recursive: true, force: true });
    if (existed) log('info', 'FOLDER_REMOVED', { file: { path: normalized, driver: 'local' } });
    return existed;
  }

  /**
   * The driver-level identity of a stored file (here, its path under the
   * storage root, e.g. "coaches/<id>/cover/<hash>.jpg"). Recorded alongside the
   * URL so a future object-storage driver can address the object directly
   * instead of parsing a public URL.
   */
  keyFor(url) {
    return this.toRelativePath(url);
  }

  /** The public URL of the stored file [key] (see keyFor). */
  urlFor(key) {
    return `${this.publicBaseUrl}${this.publicPath}/${key}`;
  }

  /** Whether [key] (see keyFor) is a file this driver holds. */
  async exists(key) {
    const normalized = path.normalize(String(key));
    if (normalized.startsWith('..') || path.isAbsolute(normalized)) return false;
    try {
      return (await fs.stat(path.join(this.rootDirectory, normalized))).isFile();
    } catch {
      return false;
    }
  }

  /** Maps a public URL back to a path inside the storage root, or null. */
  toRelativePath(url) {
    if (typeof url !== 'string' || url === '') return null;

    const marker = `${this.publicPath}/`;
    const index = url.indexOf(marker);
    if (index === -1) return null;

    const relative = url.slice(index + marker.length);

    // Refuses anything that would escape the storage root.
    const normalized = path.normalize(relative);
    if (normalized.startsWith('..') || path.isAbsolute(normalized)) return null;

    return normalized;
  }
}

export default LocalStorageDriver;
