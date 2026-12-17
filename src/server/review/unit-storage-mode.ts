import { env } from "~/env";

/**
 * Where review units are read from.
 *
 * `versioned` reads a snapshot's members from the unit arrays of its
 * `snapshot_file` rows and their payloads from `review_unit_version`, and
 * names units to clients by version id. `legacy` reads the snapshot's
 * `review_unit` rows and names units by row id.
 */
export type ReviewUnitStorageMode = "legacy" | "versioned";

let modeOverride: ReviewUnitStorageMode | undefined;

/** The storage mode reads use, from `REVIEW_UNIT_STORAGE`. */
export function reviewUnitStorageMode(): ReviewUnitStorageMode {
  return modeOverride ?? env.REVIEW_UNIT_STORAGE;
}

/**
 * Replaces the configured storage mode until it is called again without one,
 * so a test or benchmark can compare both modes in one process.
 */
export function overrideReviewUnitStorageMode(mode?: ReviewUnitStorageMode) {
  modeOverride = mode;
}

/**
 * Reports whether a snapshot's units are read from its unit arrays.
 *
 * A snapshot published before its units were stored as versions keeps
 * `unitStorage = 1` until the backfill completes it, and is read from its
 * rows whatever the mode.
 */
export function readsUnitVersions(snapshot: { unitStorage: number }) {
  return reviewUnitStorageMode() === "versioned" && snapshot.unitStorage >= 2;
}
