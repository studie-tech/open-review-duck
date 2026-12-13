import {
  type FileReviewUnit,
  outstandingReviewFileUnits,
  type ReviewFileEntry,
  type ReviewFileManifestEntry,
  reviewFileEntries,
  sortByReviewFileTreeOrder,
} from "~/lib/review-files";

/**
 * Lists a snapshot's files in the order the path panel shows them, folders
 * before files at each level, which is the order the file counter, the
 * previous/next controls and sign-off advance follow.
 */
export function readingOrder<Unit extends FileReviewUnit>(
  files: readonly ReviewFileManifestEntry[],
  units: readonly Unit[],
) {
  return sortByReviewFileTreeOrder(reviewFileEntries(files, units));
}

/**
 * Picks the unit a whole-branch read opens on: the first outstanding unit of
 * the first file, in the same file order the path panel and the
 * previous/next controls use, that still has something to read.
 */
export function firstUnreadUnit<Unit extends FileReviewUnit>(
  files: readonly ReviewFileEntry<Unit>[],
) {
  for (const file of files) {
    const unit = outstandingReviewFileUnits(file)[0];
    if (unit) return unit;
  }
  return files.find(({ units }) => units.length > 0)?.units[0];
}

/**
 * Finds the next file with outstanding units after the given one, wrapping
 * to the start once, so signing a file off can carry the reader onward.
 */
export function nextUnreadFile<Unit extends FileReviewUnit>(
  files: readonly ReviewFileEntry<Unit>[],
  currentFileId: string,
) {
  const start = files.findIndex(({ id }) => id === currentFileId);
  for (let offset = 1; offset < files.length; offset += 1) {
    const file = files[(start + offset + files.length) % files.length];
    if (
      file &&
      file.id !== currentFileId &&
      outstandingReviewFileUnits(file).length > 0
    ) {
      return file;
    }
  }
  return undefined;
}
