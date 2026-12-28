import mongoose from 'mongoose';

import env from '../config/env.js';
import logger from '../config/logger.js';
import { ROLE_COACH, hasRole } from '../constants/roles.js';
import Coach from '../models/coach.model.js';
import Post, {
  CROP_MAX_ZOOM,
  MEDIA_TYPES,
  POST_ASPECT_RATIOS,
  POST_MAX_IMAGES,
  POST_TEXT_MAX,
  POST_TYPES,
} from '../models/post.model.js';
import PostLike from '../models/post-like.model.js';
import PostSave from '../models/post-save.model.js';
import User from '../models/user.model.js';
import { assertValidImage } from '../utils/image.js';
import { assertValidVideo } from '../utils/video.js';
import { ERROR_CODES, badRequest, conflict, forbidden, notFound } from '../utils/errors.js';
import { PAGE_SIZE } from '../utils/pagination.js';
import { postMediaExists, removePostMedia, savePostMedia } from './feed-media-storage.service.js';
import { runJob, traced } from '../logging/index.js';

/**
 * The Feed: one post system for every author. Coaches publish today; members
 * will publish through the same calls once `env.feed.memberPublishing` is on.
 *
 * Every identity comes from the authenticated account, never from the request.
 * Only published posts by active authors are shown, and nothing about a post's
 * author is stored on it: names and pictures are read when the post is shown.
 */

/** A draft whose upload never finished is deleted, with its files, after this. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DIMENSION = 20000;
const MAX_DURATION_MS = 60 * 60 * 1000;
const CLIENT_REQUEST_ID_MAX = 64;

const postNotFound = () => notFound(ERROR_CODES.POST_NOT_FOUND, 'Post not found');
const invalid = (message) => badRequest(ERROR_CODES.VALIDATION_ERROR, message);

// --- input -------------------------------------------------------------------

/** Optional on a draft: posts without one keep each item's own shape. */
const aspectRatioOf = (value) => {
  if (value === undefined || value === null) return null;
  if (!POST_ASPECT_RATIOS.includes(value)) throw invalid(`aspectRatio must be one of ${POST_ASPECT_RATIOS.join(', ')}`);
  return value;
};

/**
 * One entry per media slot (or none), in slot order: `{ aspectRatio?, x, y, zoom }`
 * or null. Returns each slot's own ratio and crop.
 */
const cropsOf = (value, count) => {
  if (value === undefined || value === null) return Array(count).fill({ aspectRatio: null, crop: null });
  if (!Array.isArray(value) || value.length !== count) throw invalid(`crops must have one entry per media item (${count})`);
  return value.map((entry, i) => {
    if (entry === null) return { aspectRatio: null, crop: null };
    if (typeof entry !== 'object') throw invalid(`crops[${i}] must be an object`);
    const num = (v, min, max) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : NaN);
    const crop = { x: num(entry.x, -1, 1), y: num(entry.y, -1, 1), zoom: num(entry.zoom, 1, CROP_MAX_ZOOM) };
    if (Object.values(crop).some(Number.isNaN)) {
      throw invalid(`crops[${i}] needs x and y from -1 to 1 and zoom from 1 to ${CROP_MAX_ZOOM}`);
    }
    return { aspectRatio: aspectRatioOf(entry.aspectRatio), crop };
  });
};

/**
 * Characters as a person sees them (grapheme clusters): an emoji, a flag or
 * an accented letter is one, as in the app's counter - not JS `length`,
 * which counts UTF-16 units (an emoji is 2 to 11).
 */
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export const charCount = (text) => {
  let n = 0;
  for (const _ of graphemes.segment(text)) n += 1;
  return n;
};
/** The first [max] characters (never half an emoji). */
const firstChars = (text, max) => {
  let out = '';
  let n = 0;
  for (const { segment } of graphemes.segment(text)) {
    if (n === max) break;
    out += segment;
    n += 1;
  }
  return out;
};

const requiredText = (value, label, max) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw invalid(`${label} is required`);
  if (charCount(text) > max) throw invalid(`${label} must be at most ${max} characters`);
  return text;
};

const postType = (value) => {
  if (!POST_TYPES.includes(value)) throw invalid(`type must be one of: ${POST_TYPES.join(', ')}`);
  return value;
};

/** A malformed `limit` is a 400; any valid one (an older app's 20 or 50 too) gets the standard page. */
const pageSize = (value) => {
  if (value === undefined) return PAGE_SIZE;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw invalid('limit must be a positive integer');
  return PAGE_SIZE;
};

const feedType = (value) => {
  if (value === undefined || value === 'all') return null;
  return postType(value);
};

/** `images` or `video` narrows a list; absent or `all` leaves it whole. */
const feedMediaType = (value) => {
  if (value === undefined || value === 'all') return null;
  if (!MEDIA_TYPES.includes(value)) throw invalid(`mediaType must be one of: all, ${MEDIA_TYPES.join(', ')}`);
  return value;
};

/** An optional measured size: a whole number in range, or null. */
const measurement = (value, label, max) => {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw invalid(`${label} must be a whole number from 1 to ${max}`);
  return n;
};

const objectId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw postNotFound();
  return new mongoose.Types.ObjectId(String(id));
};

// --- cursors -----------------------------------------------------------------

/** Opaque to the app: the last item's sort time and id. */
const encodeCursor = (at, id) => Buffer.from(`${new Date(at).toISOString()}_${id}`).toString('base64url');

const decodeCursor = (cursor) => {
  const [iso, id] = Buffer.from(String(cursor), 'base64url').toString('utf8').split('_');
  const at = new Date(iso);
  if (Number.isNaN(at.getTime()) || !mongoose.isValidObjectId(id)) throw invalid('cursor is invalid');
  return { at, id: new mongoose.Types.ObjectId(id) };
};

/** Strictly after the cursor in (field desc, _id desc) order, so pages never overlap. */
const afterCursor = (field, cursor) => {
  if (cursor === undefined) return {};
  const { at, id } = decodeCursor(cursor);
  return { $or: [{ [field]: { $lt: at } }, { [field]: at, _id: { $lt: id } }] };
};

// --- who may publish, and whose posts are shown -------------------------------

/**
 * The author identity [user] publishes as. A coach publishes as their coach
 * profile. Anyone else is a member, refused until member publishing is on.
 */
export const publisherOf = async (user) => {
  if (hasRole(user, ROLE_COACH)) {
    const coach = await Coach.findOne({ userId: user._id }, { _id: 1, status: 1 }).lean();
    if (!coach) throw notFound(ERROR_CODES.COACH_NOT_FOUND, 'You do not have a coach profile');
    if (coach.status !== 'active') throw forbidden(ERROR_CODES.COACH_INACTIVE, 'Your coach profile is not active');
    return { authorType: 'coach', authorCoachId: coach._id };
  }
  if (!env.feed.memberPublishing) {
    throw forbidden(ERROR_CODES.POST_PUBLISHING_DISABLED, 'Posting is not available for your account');
  }
  return { authorType: 'member', authorCoachId: null };
};

/**
 * Coach profiles whose posts may be shown: the profile is active and so is the
 * account behind it.
 *
 * ponytail: reads every active coach id per Feed request - fine for the coach
 * roster (dozens); denormalise an author status onto posts if it grows large.
 */
const visibleCoachIds = async () => {
  const coaches = await Coach.find({ status: 'active' }, { _id: 1, userId: 1 }).lean();
  const active = await User.find({ _id: { $in: coaches.map((c) => c.userId) }, status: 'active' }, { _id: 1 }).lean();
  const activeIds = new Set(active.map((u) => String(u._id)));
  return coaches.filter((c) => activeIds.has(String(c.userId))).map((c) => c._id);
};

/**
 * The query every member-facing read starts from. Member posts are included
 * only once member publishing is on; their authors' account status is then
 * checked as the page is shown.
 */
const visibleQuery = async () => {
  const coachIds = await visibleCoachIds();
  if (!env.feed.memberPublishing) {
    return { status: 'published', authorType: 'coach', authorCoachId: { $in: coachIds } };
  }
  return {
    status: 'published',
    $or: [{ authorType: 'coach', authorCoachId: { $in: coachIds } }, { authorType: 'member' }],
  };
};

/** A post the viewer may see and act on, or 404. Hidden, removed and inactive authors look the same. */
const visiblePost = async (postId) => {
  const post = await Post.findOne({ ...(await visibleQuery()), _id: objectId(postId) }).lean();
  if (!post) throw postNotFound();
  if (post.authorType === 'member' && !(await User.exists({ _id: post.authorUserId, status: 'active' }))) {
    throw postNotFound();
  }
  return post;
};

// --- presentation ------------------------------------------------------------

const toMediaView = (m) => ({
  id: m.id,
  kind: m.kind,
  url: m.url,
  width: m.width ?? null,
  height: m.height ?? null,
  position: m.position,
  aspectRatio: m.aspectRatio ?? null,
  crop: m.crop ? { x: m.crop.x, y: m.crop.y, zoom: m.crop.zoom } : null,
  ...(m.kind === 'video' ? { thumbnailUrl: m.thumbnailUrl ?? null, durationMs: m.durationMs ?? null } : {}),
});

/**
 * Posts as the app shows them, in the order given, for [viewerId]. Authors and
 * the viewer's likes and saves are read once for the whole page. A post whose
 * author can no longer be shown (inactive, deleted) is dropped.
 */
const present = async (docs, viewerId, { requireActiveAuthor = true, viewerState = true } = {}) => {
  if (docs.length === 0) return [];
  const ids = docs.map((d) => d._id);
  const coachIds = docs.filter((d) => d.authorCoachId).map((d) => d.authorCoachId);
  const [coaches, users, likes, saves] = await Promise.all([
    Coach.find({ _id: { $in: coachIds } }, { userId: 1, status: 1, 'profile.profilePicture': 1 }).lean(),
    User.find(
      { _id: { $in: docs.map((d) => d.authorUserId) } },
      { status: 1, 'profile.name': 1, 'profile.profilePicture': 1 },
    ).lean(),
    viewerState ? PostLike.find({ userId: viewerId, postId: { $in: ids } }, { postId: 1 }).lean() : [],
    viewerState ? PostSave.find({ userId: viewerId, postId: { $in: ids } }, { postId: 1 }).lean() : [],
  ]);
  const coachById = new Map(coaches.map((c) => [String(c._id), c]));
  const userById = new Map(users.map((u) => [String(u._id), u]));
  const liked = new Set(likes.map((l) => String(l.postId)));
  const saved = new Set(saves.map((s) => String(s.postId)));

  return docs.flatMap((doc) => {
    const user = userById.get(String(doc.authorUserId));
    const coach = doc.authorCoachId ? coachById.get(String(doc.authorCoachId)) : null;
    if (requireActiveAuthor) {
      if (user?.status !== 'active') return [];
      if (doc.authorType === 'coach' && coach?.status !== 'active') return [];
    }
    const id = String(doc._id);
    return [
      {
        id,
        authorType: doc.authorType,
        type: doc.type,
        // Older posts may have a title; new ones never do. Still sent, so
        // older apps keep reading posts.
        title: doc.title ?? '',
        text: doc.text,
        status: doc.status,
        publishedAt: doc.publishedAt ? doc.publishedAt.toISOString() : null,
        editedAt: doc.editedAt ? doc.editedAt.toISOString() : null,
        author: {
          userId: String(doc.authorUserId),
          coachId: doc.authorCoachId ? String(doc.authorCoachId) : null,
          name: user?.profile?.name ?? null,
          role: doc.authorType,
          // Every coach profile is created by GOGETFIT; members are never badged.
          verified: doc.authorType === 'coach',
          // A coach is shown with their own professional photo, a member with
          // their avatar - the only public picture either has.
          avatarUrl:
            doc.authorType === 'coach' ? (coach?.profile?.profilePicture?.url ?? null) : (user?.profile?.profilePicture ?? null),
        },
        mediaType: doc.mediaType,
        aspectRatio: doc.aspectRatio ?? null,
        media: [...doc.media].sort((a, b) => a.position - b.position).map(toMediaView),
        likeCount: doc.likeCount ?? 0,
        likedByMe: liked.has(id),
        savedByMe: saved.has(id),
        canEdit: String(doc.authorUserId) === String(viewerId) && doc.status === 'published',
      },
    ];
  });
};

/** The author's view of a draft: which slots are filled, nothing else. */
const toDraftView = (doc) => ({
  id: String(doc._id),
  status: doc.status,
  type: doc.type,
  title: doc.title ?? '',
  text: doc.text,
  mediaType: doc.mediaType,
  aspectRatio: doc.aspectRatio ?? null,
  media: [...doc.media]
    .sort((a, b) => a.position - b.position)
    .map((m) => ({ ...toMediaView(m), uploaded: Boolean(m.url), thumbnailUploaded: m.kind === 'video' ? Boolean(m.thumbnailUrl) : undefined })),
});

// --- authoring -----------------------------------------------------------------

/**
 * Deletes [authorUserId]'s drafts (or everyone's, with no author) that never
 * finished uploading. The draft is deleted first, and only while still a draft,
 * so a post that was published in the meantime keeps every file.
 */
export const cleanupAbandonedDrafts = async ({ authorUserId = null, now = new Date(), ttlMs = DRAFT_TTL_MS } = {}) => {
  const stale = await Post.find(
    { status: 'uploading', createdAt: { $lt: new Date(now.getTime() - ttlMs) }, ...(authorUserId ? { authorUserId } : {}) },
    { media: 1 },
  ).lean();
  let removed = 0;
  for (const draft of stale) {
    const { deletedCount } = await Post.deleteOne({ _id: draft._id, status: 'uploading' });
    if (deletedCount !== 1) continue;
    removed += 1;
    for (const m of draft.media) {
      await removePostMedia(m.storageKey);
      await removePostMedia(m.thumbnailStorageKey);
    }
  }
  return removed;
};

/**
 * `POST /coach/feed/posts` - step 1 of publishing: a draft with an empty slot
 * per expected file. A retry with the same `clientRequestId` returns the same
 * draft rather than a second one.
 */
const createDraftImpl = async (user, body = {}) => {
  const author = await publisherOf(user);
  const type = postType(body.type);
  // The description is the post's only text. A `title` from an older app is
  // ignored: new posts have none.
  const text = requiredText(body.text, 'text', POST_TEXT_MAX);
  if (body.mediaType !== 'images' && body.mediaType !== 'video') throw invalid("mediaType must be 'images' or 'video'");
  const count = Number(body.mediaCount ?? (body.mediaType === 'video' ? 1 : undefined));
  if (body.mediaType === 'video' && count !== 1) throw invalid('A video post has exactly one video');
  if (body.mediaType === 'images' && (!Number.isInteger(count) || count < 1 || count > POST_MAX_IMAGES)) {
    throw invalid(`An image post has 1 to ${POST_MAX_IMAGES} images`);
  }
  const aspectRatio = aspectRatioOf(body.aspectRatio);
  const crops = cropsOf(body.crops, count);
  let clientRequestId;
  if (body.clientRequestId !== undefined) {
    clientRequestId = typeof body.clientRequestId === 'string' ? body.clientRequestId.trim() : '';
    if (!clientRequestId || clientRequestId.length > CLIENT_REQUEST_ID_MAX) throw invalid('clientRequestId is invalid');
    const existing = await Post.findOne({ authorUserId: user._id, clientRequestId }).lean();
    if (existing) return toDraftView(existing);
  }

  // Housekeeping: this author's abandoned drafts go before a new one starts.
  // Awaited as before; runJob never rejects, so a failure (logged with its
  // stack) still never blocks the new draft.
  await runJob('FEED_DRAFT_CLEANUP', async () => ({ processed: await cleanupAbandonedDrafts({ authorUserId: user._id }) }), {
    ids: { authorUserId: String(user._id) },
  });

  const kind = body.mediaType === 'video' ? 'video' : 'image';
  try {
    const doc = await Post.create({
      authorUserId: user._id,
      ...author,
      type,
      text,
      mediaType: body.mediaType,
      aspectRatio,
      media: Array.from({ length: count }, (_, i) => ({ id: `media_${i + 1}`, kind, position: i, ...crops[i] })),
      status: 'uploading',
      clientRequestId,
    });
    return toDraftView(doc.toObject());
  } catch (error) {
    // Two retries at once: the unique index let one through; return that one.
    if (error?.code === 11000 && clientRequestId) {
      return toDraftView(await Post.findOne({ authorUserId: user._id, clientRequestId }).lean());
    }
    throw error;
  }
};

/** The caller's own post, any status, or 404 - another author's post is never acknowledged. */
const ownPost = async (user, postId) => {
  const post = await Post.findOne({ _id: objectId(postId), authorUserId: user._id }).lean();
  if (!post || post.status === 'removed' || post.status === 'hidden') throw postNotFound();
  return post;
};

/**
 * `PUT /coach/feed/posts/:id/media/:index` (and `/thumbnail`) - step 2: one
 * file into one slot of a draft. The bytes decide the type, never the header.
 * Uploading again replaces the slot (a retry); a published post is refused.
 */
const uploadPostMediaImpl = async (user, postId, index, buffer, { slot = 'media', width, height, durationMs } = {}) => {
  const post = await ownPost(user, postId);
  const thumbnail = slot === 'thumbnail';
  // A published post's media is fixed - except a video's cover, which its
  // author may change (Choose Cover); the video itself never changes.
  const coverOfPublished = thumbnail && post.status === 'published';
  if (post.status !== 'uploading' && !coverOfPublished) {
    throw conflict(ERROR_CODES.POST_NOT_EDITABLE, 'Media cannot be changed after publishing');
  }
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= post.media.length) throw invalid(`index must be from 0 to ${post.media.length - 1}`);
  const target = post.media.find((m) => m.position === i);
  if (thumbnail && target.kind !== 'video') throw invalid('Only a video has a thumbnail');

  const type =
    target.kind === 'video' && !thumbnail
      ? assertValidVideo(buffer, { maxBytes: env.storage.maxVideoUploadBytes })
      : assertValidImage(buffer, { maxBytes: env.storage.maxUploadBytes });

  const set = {};
  const prefix = `media.${post.media.indexOf(target)}`;
  if (!thumbnail) {
    set[`${prefix}.width`] = measurement(width, 'width', MAX_DIMENSION);
    set[`${prefix}.height`] = measurement(height, 'height', MAX_DIMENSION);
    if (target.kind === 'video') set[`${prefix}.durationMs`] = measurement(durationMs, 'durationMs', MAX_DURATION_MS);
  }

  const stored = await savePostMedia(buffer, {
    postId: post._id,
    slot: thumbnail ? `media-${i}-thumbnail` : `media-${i}`,
    extension: type.extension,
  });
  set[thumbnail ? `${prefix}.thumbnailUrl` : `${prefix}.url`] = stored.url;
  set[thumbnail ? `${prefix}.thumbnailStorageKey` : `${prefix}.storageKey`] = stored.storageKey;

  // Only while still a draft: a publish that won the race keeps its media.
  // A published video's new cover: only while still published (not removed).
  if (coverOfPublished) set.editedAt = new Date();
  let before;
  try {
    before = await Post.findOneAndUpdate(
      { _id: post._id, authorUserId: user._id, status: coverOfPublished ? 'published' : 'uploading' },
      { $set: set },
      { new: false },
    ).lean();
  } catch (error) {
    // Nothing references the new file: it goes, and the draft is as it was.
    await removePostMedia(stored.storageKey);
    throw error;
  }
  if (!before) {
    await removePostMedia(stored.storageKey);
    throw conflict(ERROR_CODES.POST_NOT_EDITABLE, 'Media cannot be changed after publishing');
  }
  // A replaced file goes; the same bytes again keep the same (content-hashed) key.
  const previous = before.media.find((m) => m.position === i);
  const previousKey = thumbnail ? previous?.thumbnailStorageKey : previous?.storageKey;
  if (previousKey && previousKey !== stored.storageKey) await removePostMedia(previousKey);

  return toDraftView(await Post.findById(post._id).lean());
};

/**
 * `POST /coach/feed/posts/:id/publish` - step 3: the draft becomes visible, but
 * only with every file present. A video's thumbnail is optional: without one
 * thumbnailUrl stays null and the app shows the video's own first frame. A
 * thumbnail that was uploaded must still be there. Publishing twice returns
 * the same post: a retried tap never makes a second one.
 */
const publishPostImpl = async (user, postId) => {
  const post = await ownPost(user, postId);
  if (post.status === 'published') return (await present([post], user._id, { requireActiveAuthor: false }))[0];

  for (const m of post.media) {
    if (!m.url) throw badRequest(ERROR_CODES.POST_INCOMPLETE, `Media ${m.position + 1} has not been uploaded`);
    for (const key of [m.storageKey, m.kind === 'video' ? m.thumbnailStorageKey : null].filter(Boolean)) {
      if (!(await postMediaExists(key))) {
        throw badRequest(ERROR_CODES.POST_INCOMPLETE, `Media ${m.position + 1} is missing - upload it again`);
      }
    }
  }

  const published = await Post.findOneAndUpdate(
    { _id: post._id, authorUserId: user._id, status: 'uploading' },
    { $set: { status: 'published', publishedAt: new Date() } },
    { new: true },
  ).lean();
  const doc = published ?? (await ownPost(user, postId));
  if (doc.status !== 'published') throw postNotFound();
  return (await present([doc], user._id, { requireActiveAuthor: false }))[0];
};

/**
 * `PATCH /coach/feed/posts/:id` - the description (`text`) only. Media is fixed
 * once published. A `title` from an older app is accepted and ignored, so an
 * existing title is never changed or cleared.
 */
const editPostImpl = async (user, postId, body = {}) => {
  const other = Object.keys(body).filter((key) => key !== 'title' && key !== 'text');
  if (other.length) throw invalid(`Only the text can be edited (not ${other.join(', ')})`);
  if (body.text === undefined) throw invalid('Send the text to change');
  const set = { text: requiredText(body.text, 'text', POST_TEXT_MAX) };

  const doc = await Post.findOneAndUpdate(
    { _id: objectId(postId), authorUserId: user._id, status: 'published' },
    { $set: { ...set, editedAt: new Date() } },
    { new: true, runValidators: true },
  ).lean();
  if (!doc) throw postNotFound();
  return (await present([doc], user._id, { requireActiveAuthor: false }))[0];
};

/**
 * `DELETE /coach/feed/posts/:id` - a soft delete that keeps who and when. The
 * files stay: removing them is a separate, deliberate clean-up. Deleting again
 * succeeds quietly.
 */
const deletePostImpl = async (user, postId) => {
  const id = objectId(postId);
  const doc = await Post.findOneAndUpdate(
    { _id: id, authorUserId: user._id, status: { $in: ['uploading', 'published'] } },
    { $set: { status: 'removed', removedAt: new Date(), removedBy: user._id } },
    { new: true },
  ).lean();
  if (doc) return { id: String(doc._id), status: doc.status };
  if (await Post.exists({ _id: id, authorUserId: user._id, status: 'removed' })) return { id: String(id), status: 'removed' };
  throw postNotFound();
};

// --- reading -------------------------------------------------------------------

const page = async (query, sortField, { limit, cursor }, viewerId, presentOptions) => {
  const size = pageSize(limit);
  const filter = cursor === undefined ? query : { $and: [query, afterCursor(sortField, cursor)] };
  const docs = await Post.find(filter).sort({ [sortField]: -1, _id: -1 }).limit(size + 1).lean();
  const shown = docs.slice(0, size);
  const last = shown.at(-1);
  return {
    posts: await present(shown, viewerId, presentOptions),
    nextCursor: docs.length > size ? encodeCursor(last[sortField], last._id) : null,
  };
};

/** An optional coach filter: a valid id, or a 400 (never "everyone"). */
const feedCoachId = (value) => {
  if (value === undefined || value === '') return null;
  if (!mongoose.isValidObjectId(value)) throw invalid('coachId must be a valid id');
  return new mongoose.Types.ObjectId(String(value));
};

/**
 * `GET /feed` - every visible author's published posts, newest first,
 * optionally narrowed to one post type, one media type and/or one coach (a
 * coach profile's posts). The coach filter is added on top of the visibility
 * rules, so an inactive coach still shows nothing.
 */
export const listFeed = async (user, { type, mediaType, coachId, limit, cursor } = {}) => {
  // [user] is null for a guest (see feed.routes): no likes, saves or edit rights to show.
  const kind = feedType(type);
  const media = feedMediaType(mediaType);
  const coach = feedCoachId(coachId);
  const visible = await visibleQuery();
  const narrowed = { ...(kind ? { type: kind } : {}), ...(media ? { mediaType: media } : {}) };
  const query = coach
    ? { $and: [visible, { authorType: 'coach', authorCoachId: coach, ...narrowed }] }
    : { ...visible, ...narrowed };
  return page(query, 'publishedAt', { limit, cursor }, user?._id ?? null, { viewerState: Boolean(user) });
};

export const HOME_PREVIEW_SIZE = 3;

/** Home's four sections: each is one post type in one media type. */
export const HOME_SECTIONS = {
  transformationPosts: { type: 'transformation', mediaType: 'images' },
  articlePosts: { type: 'article', mediaType: 'images' },
  transformationVideos: { type: 'transformation', mediaType: 'video' },
  articleVideos: { type: 'article', mediaType: 'video' },
};

/** What a preview card needs: no caption, likes or saves. */
const PREVIEW_FIELDS = {
  authorUserId: 1,
  authorType: 1,
  authorCoachId: 1,
  type: 1,
  title: 1,
  text: 1,
  mediaType: 1,
  aspectRatio: 1,
  media: 1,
  status: 1,
  publishedAt: 1,
};

export const PREVIEW_TEXT_MAX = 200;

const excerpt = (text) =>
  charCount(text) > PREVIEW_TEXT_MAX ? `${firstChars(text, PREVIEW_TEXT_MAX - 1).trimEnd()}…` : text;

/** A presented post cut down to one card: its first media item as the cover. */
const toPreview = (post) => {
  const cover = post.media[0];
  return {
    id: post.id,
    type: post.type,
    mediaType: post.mediaType,
    // The description, cut to what a card can show; an older title-only post
    // shows its title.
    text: excerpt(post.text || post.title || ''),
    publishedAt: post.publishedAt,
    author: { name: post.author.name, avatarUrl: post.author.avatarUrl, verified: post.author.verified },
    aspectRatio: post.aspectRatio,
    mediaCount: post.media.length,
    cover: cover
      ? {
          kind: cover.kind,
          // A video's cover is its poster; one uploaded without a poster has none.
          url: cover.kind === 'video' ? cover.thumbnailUrl : cover.url,
          width: cover.width,
          height: cover.height,
          aspectRatio: cover.aspectRatio,
          crop: cover.crop,
          durationMs: cover.kind === 'video' ? cover.durationMs : null,
        }
      : null,
  };
};

/**
 * `GET /feed/home-preview` - the newest [HOME_PREVIEW_SIZE] visible posts of
 * each Home section, in one response. Four small indexed reads run together,
 * then the authors of all of them are read once.
 */
export const homePreview = async (user) => {
  const visible = await visibleQuery();
  const sections = Object.entries(HOME_SECTIONS);
  const lists = await Promise.all(
    sections.map(([, filter]) =>
      Post.find({ ...visible, ...filter }, PREVIEW_FIELDS)
        .sort({ publishedAt: -1, _id: -1 })
        .limit(HOME_PREVIEW_SIZE)
        .lean(),
    ),
  );
  const shown = new Map((await present(lists.flat(), user._id, { viewerState: false })).map((p) => [p.id, p]));
  return Object.fromEntries(
    sections.map(([key], i) => [key, lists[i].flatMap((doc) => (shown.has(String(doc._id)) ? [toPreview(shown.get(String(doc._id)))] : []))]),
  );
};

/** `GET /coach/feed/posts` - the caller's own published posts, newest first. */
export const listOwnPosts = async (user, { type, limit, cursor } = {}) => {
  const kind = feedType(type);
  const query = { authorUserId: user._id, status: 'published', ...(kind ? { type: kind } : {}) };
  return page(query, 'publishedAt', { limit, cursor }, user._id, { requireActiveAuthor: false });
};

/** `GET /feed/posts/:id` - one visible post, or 404. */
export const getPost = async (user, postId) => {
  const post = await visiblePost(postId);
  const [view] = await present([post], user._id);
  if (!view) throw postNotFound();
  return view;
};

// --- likes and saves ------------------------------------------------------------

const likeState = async (postId, userId) => {
  const [post, mine] = await Promise.all([
    Post.findById(postId, { likeCount: 1 }).lean(),
    PostLike.exists({ postId, userId }),
  ]);
  return { postId: String(postId), liked: Boolean(mine), likeCount: post?.likeCount ?? 0 };
};

/**
 * Runs [work] in a transaction. A duplicate-key error means another request for
 * the same account and post got there first, which is the state wanted anyway.
 */
const atomically = async (work) => {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(() => work(session));
  } catch (error) {
    if (error?.code !== 11000) throw error;
  } finally {
    await session.endSession();
  }
};

/** `PUT /feed/posts/:id/like` - idempotent: a second like changes nothing. */
export const likePost = async (user, postId) => {
  const post = await visiblePost(postId);
  await atomically(async (session) => {
    const result = await PostLike.updateOne(
      { postId: post._id, userId: user._id },
      { $setOnInsert: { createdAt: new Date() } },
      { upsert: true, session },
    );
    if (result.upsertedCount === 1) await Post.updateOne({ _id: post._id }, { $inc: { likeCount: 1 } }, { session });
  });
  return likeState(post._id, user._id);
};

/** `DELETE /feed/posts/:id/like` - only an existing like lowers the count, never below 0. */
export const unlikePost = async (user, postId) => {
  const post = await visiblePost(postId);
  await atomically(async (session) => {
    const { deletedCount } = await PostLike.deleteOne({ postId: post._id, userId: user._id }, { session });
    if (deletedCount === 1) {
      await Post.updateOne({ _id: post._id, likeCount: { $gt: 0 } }, { $inc: { likeCount: -1 } }, { session });
    }
  });
  return likeState(post._id, user._id);
};

/** `PUT /feed/posts/:id/save` - private and idempotent. */
export const savePost = async (user, postId) => {
  const post = await visiblePost(postId);
  try {
    await PostSave.updateOne(
      { postId: post._id, userId: user._id },
      { $setOnInsert: { createdAt: new Date() } },
      { upsert: true },
    );
  } catch (error) {
    if (error?.code !== 11000) throw error;
  }
  return { postId: String(post._id), saved: true };
};

/** `DELETE /feed/posts/:id/save` - also works for a post that has since disappeared. */
export const unsavePost = async (user, postId) => {
  const id = objectId(postId);
  await PostSave.deleteOne({ postId: id, userId: user._id });
  return { postId: String(id), saved: false };
};

/**
 * `GET /users/me/saved-posts` - the caller's saves, most recent first. A saved
 * post that is no longer visible (removed, hidden, coach inactive) is skipped
 * inside the query, so a page is still full; only a member author found
 * inactive while presenting can shorten it, and `nextCursor` then continues.
 */
export const listSavedPosts = async (user, { limit, cursor } = {}) => {
  const size = pageSize(limit);
  const query = { userId: user._id };
  const filter = cursor === undefined ? query : { $and: [query, afterCursor('createdAt', cursor)] };
  const visible = await visibleQuery();
  const rows = await PostSave.aggregate([
    { $match: filter },
    { $sort: { createdAt: -1, _id: -1 } },
    {
      $lookup: {
        from: Post.collection.name,
        let: { postId: '$postId' },
        pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$postId'] } } }, { $match: visible }],
        as: 'post',
      },
    },
    { $unwind: '$post' },
    { $limit: size + 1 },
  ]);
  const shown = rows.slice(0, size);
  const last = shown.at(-1);
  return {
    posts: await present(shown.map((r) => r.post), user._id),
    nextCursor: rows.length > size ? encodeCursor(last.createdAt, last._id) : null,
  };
};

// Execution logging: start / completion / failure of these operations, tied to the request.
export const createDraft = traced('feed.createDraft', createDraftImpl, { event: 'FEED_DRAFT_CREATE', describe: (user) => ({ authorUserId: String(user?._id ?? '') }) });
export const uploadPostMedia = traced('feed.uploadPostMedia', uploadPostMediaImpl, { event: 'FEED_MEDIA_UPLOAD', describe: (user, postId, index, buffer) => ({ postId: String(postId), index, bytes: buffer?.length ?? 0 }) });
export const publishPost = traced('feed.publishPost', publishPostImpl, { event: 'FEED_PUBLISH', describe: (user, postId) => ({ postId: String(postId) }) });
export const editPost = traced('feed.editPost', editPostImpl, { event: 'FEED_EDIT', describe: (user, postId) => ({ postId: String(postId) }) });
export const deletePost = traced('feed.deletePost', deletePostImpl, { event: 'FEED_DELETE', describe: (user, postId) => ({ postId: String(postId) }) });

export default {
  createDraft,
  uploadPostMedia,
  publishPost,
  editPost,
  deletePost,
  listFeed,
  listOwnPosts,
  getPost,
  likePost,
  unlikePost,
  savePost,
  unsavePost,
  listSavedPosts,
  cleanupAbandonedDrafts,
  publisherOf,
};
