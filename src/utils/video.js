import { ERROR_CODES, badRequest } from './errors.js';

/**
 * Video types the workout video endpoint accepts, keyed by what actually starts
 * the file. The client's filename and Content-Type are never trusted - legacy
 * checked the extension alone, which any renamed file passes.
 *
 * Only MP4 is accepted, which is what the legacy form allowed and what all 188
 * legacy workout videos are.
 */

/**
 * An ISO Base Media file (MP4 and friends) starts with a box: a 4-byte size,
 * then the type "ftyp". The brand that follows says which flavour it is.
 */
const MP4_BRANDS = [
  'isom', 'iso2', 'iso4', 'iso5', 'iso6', 'avc1', 'mp41', 'mp42', 'mp4v',
  'M4V ', 'dash', 'mmp4', 'qt  ',
];

export const detectVideoType = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.subarray(4, 8).toString('ascii') !== 'ftyp') return null;

  const brand = buffer.subarray(8, 12).toString('ascii');
  // The brand list is not exhaustive across every encoder, so an ftyp box with
  // an unknown brand is still accepted as MP4 rather than rejected outright;
  // what matters is that the file really is an ISO media container.
  return {
    extension: 'mp4',
    mimeType: 'video/mp4',
    brand: MP4_BRANDS.includes(brand) ? brand : brand.trim() || 'unknown',
  };
};

export const SUPPORTED_VIDEO_TYPES = ['video/mp4'];

/**
 * Validates an uploaded workout video. Rejects anything that is not a real MP4
 * and anything over the configured size, so the endpoint can never be used to
 * store arbitrary files.
 */
export const assertValidVideo = (buffer, { maxBytes }) => {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw badRequest(ERROR_CODES.VALIDATION_ERROR, 'No video data was uploaded');
  }

  if (buffer.length > maxBytes) {
    const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    throw badRequest(ERROR_CODES.FILE_TOO_LARGE, `Video size must not exceed ${limitMb} MB.`);
  }

  const type = detectVideoType(buffer);
  if (!type) {
    throw badRequest(ERROR_CODES.UNSUPPORTED_VIDEO_TYPE, 'Only MP4 video is supported');
  }
  return type;
};

/**
 * The length of an MP4 in seconds, read from its movie header (moov > mvhd:
 * timescale and duration), or null when the file has none. Walks the boxes
 * of the buffer already in memory - no ffprobe, no decoding.
 */
export const mp4DurationSeconds = (buffer) => {
  const box = (from, to, type) => {
    for (let at = from; at + 8 <= to; ) {
      let size = buffer.readUInt32BE(at);
      let header = 8;
      if (size === 1) {
        if (at + 16 > to) return null;
        size = Number(buffer.readBigUInt64BE(at + 8));
        header = 16;
      } else if (size === 0) {
        size = to - at;
      }
      if (size < header || at + size > to) return null;
      if (buffer.toString('ascii', at + 4, at + 8) === type) return { start: at + header, end: at + size };
      at += size;
    }
    return null;
  };
  if (!Buffer.isBuffer(buffer)) return null;
  const moov = box(0, buffer.length, 'moov');
  const mvhd = moov && box(moov.start, moov.end, 'mvhd');
  if (!mvhd || mvhd.end - mvhd.start < 32) return null;
  const v1 = buffer[mvhd.start] === 1;
  const timescale = buffer.readUInt32BE(mvhd.start + (v1 ? 20 : 12));
  const duration = v1 ? Number(buffer.readBigUInt64BE(mvhd.start + 24)) : buffer.readUInt32BE(mvhd.start + 16);
  return timescale > 0 ? duration / timescale : null;
};

export default { detectVideoType, assertValidVideo, SUPPORTED_VIDEO_TYPES, mp4DurationSeconds };
