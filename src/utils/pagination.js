/**
 * The one pagination standard: every paginated list serves 25 items per page.
 *
 * Page-number lists: pageParams(query) -> { page, pageSize, skip }, then
 * pageMeta(page, pageSize, total) for the response. Cursor lists: PAGE_SIZE is
 * the size; fetch PAGE_SIZE + 1 rows and hand out a cursor only when the extra
 * row came back.
 *
 * Size handling is lenient on purpose: a missing, invalid or oversized size
 * becomes 25 (clamped, never rejected), so an older client asking for 50 still
 * gets a valid answer. Validators may still reject malformed values (e.g. "abc")
 * with a 400 before these run.
 */

export const PAGE_SIZE = 25;

/** Deepest page number accepted; past it, skip cost grows with no real use. */
export const MAX_PAGE = 10_000;

const positiveInt = (raw) => {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  return Number.isInteger(n) && n >= 1 ? n : null;
};

/** Page number (1..MAX_PAGE, default 1), page size and skip for a page-number request. */
export const pageParams = (query = {}) => {
  const page = Math.min(positiveInt(query.page) ?? 1, MAX_PAGE);
  const pageSize = PAGE_SIZE;
  return { page, pageSize, skip: (page - 1) * pageSize };
};

/** The standard pagination block for a page-number response. */
export const pageMeta = (page, pageSize, total) => ({
  page,
  pageSize,
  limit: pageSize,
  total,
  totalPages: Math.max(1, Math.ceil(total / pageSize)),
  hasMore: page * pageSize < total,
});
