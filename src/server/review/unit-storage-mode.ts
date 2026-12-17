import { env } from "~/env";

/**
 * Where review units are read from.
 *
 * `versioned` reads a snapshot's members from the unit arrays of its
 * `snapshot_file` rows and their payloads from `review_unit_version`, and
 * names units to clients by version id. `legacy` reads the snapshot's
 * `review_unit` rows and names units by row id, for the snapshots that have
 * rows: it rolls reads of `unitStorage = 2` snapshots back to their rows,
 * and a `unitStorage = 3` snapshot, which has none, is read from versions
 * either way.
 */
export type ReviewUnitStorageMode = "legacy" | "versioned";

/**
 * The `unitStorage` of a snapshot published as versions alone, without
 * `review_unit` rows, concept member rows or per-snapshot copies of review
 * state.
 */
export const VERSIONS_ONLY_UNIT_STORAGE = 3;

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
 * rows whatever the mode. One stored both ways (`unitStorage = 2`) is read as
 * the mode says, and one stored as versions alone is read from them in
 * either mode.
 */
export function readsUnitVersions(snapshot: { unitStorage: number }) {
  return (
    snapshot.unitStorage >= VERSIONS_ONLY_UNIT_STORAGE ||
    (reviewUnitStorageMode() === "versioned" && snapshot.unitStorage >= 2)
  );
}

/**
 * Reports whether a snapshot has `review_unit` rows: every snapshot not
 * published as versions alone.
 */
export function hasUnitRows(snapshot: { unitStorage: number }) {
  return snapshot.unitStorage < VERSIONS_ONLY_UNIT_STORAGE;
}
