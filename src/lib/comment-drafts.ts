const COMMENT_DRAFT_STORAGE_PREFIX = "reviewduck:comment-draft";
const COMMENT_DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

type DraftStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "key" | "length"
>;

/**
 * Where an unposted comment was being written.
 *
 * `pullRequest` is any stable identity of the pull request, such as its
 * ReviewDuck id or its provider URL.
 */
export type CommentDraftLocation =
  | { pullRequest: string; path: string; line: number }
  | { pullRequest: string; threadExternalId: string };

/** Names the storage slot for one line comment or one conversation reply. */
export function commentDraftKey(location: CommentDraftLocation) {
  return "threadExternalId" in location
    ? `${COMMENT_DRAFT_STORAGE_PREFIX}:${location.pullRequest}:reply:${location.threadExternalId}`
    : `${COMMENT_DRAFT_STORAGE_PREFIX}:${location.pullRequest}:line:${location.line}:${location.path}`;
}

/** Reads a saved draft, or an empty string when there is none or it expired. */
export function readCommentDraft(
  storage: Pick<Storage, "getItem"> | undefined,
  location: CommentDraftLocation,
  now = Date.now(),
) {
  try {
    const stored = storage?.getItem(commentDraftKey(location));
    if (!stored) return "";
    const draft = JSON.parse(stored) as { body?: unknown; savedAt?: unknown };
    if (
      typeof draft.savedAt !== "number" ||
      now - draft.savedAt > COMMENT_DRAFT_MAX_AGE_MS
    ) {
      return "";
    }
    return typeof draft.body === "string" ? draft.body : "";
  } catch {
    return "";
  }
}

/**
 * Saves the text of an unposted comment, or forgets it once it is empty.
 *
 * Drafts outlive closing the composer, switching files and reloading, and
 * are dropped after a month so abandoned ones do not pile up.
 */
export function writeCommentDraft(
  storage: DraftStorage | undefined,
  location: CommentDraftLocation,
  body: string,
  now = Date.now(),
) {
  if (!storage) return;
  const key = commentDraftKey(location);
  try {
    if (!body.trim()) {
      storage.removeItem(key);
      return;
    }
    // Expired drafts go first, so they cannot use up the space a new one needs.
    if (storage.getItem(key) === null) pruneCommentDrafts(storage, now);
    storage.setItem(key, JSON.stringify({ body, savedAt: now }));
  } catch {
    // Browser privacy settings can make local storage unavailable.
  }
}

/** Removes drafts nobody has touched for longer than the retention window. */
function pruneCommentDrafts(storage: DraftStorage, now: number) {
  const expired: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key?.startsWith(`${COMMENT_DRAFT_STORAGE_PREFIX}:`)) continue;
    try {
      const { savedAt } = JSON.parse(storage.getItem(key) ?? "{}") as {
        savedAt?: unknown;
      };
      if (
        typeof savedAt !== "number" ||
        now - savedAt > COMMENT_DRAFT_MAX_AGE_MS
      ) {
        expired.push(key);
      }
    } catch {
      expired.push(key);
    }
  }
  for (const key of expired) storage.removeItem(key);
}

/**
 * Whether a published comment came from the line composer.
 *
 * AI findings and proposals post on a line without the composer, so they leave
 * a reviewer's saved draft for that line alone.
 */
export function publishedFromComposer(published: { aiJobId?: string }) {
  return published.aiJobId === undefined;
}

/** Returns the browser's local storage, when this context may use it. */
export function browserDraftStorage() {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}
