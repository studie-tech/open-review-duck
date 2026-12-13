/**
 * The review-unit columns the review workspace reads.
 *
 * The workspace payload is embedded in the review document and grows with
 * every unit of the snapshot, so it carries only what the reader renders,
 * navigates by and needs to locate each unit's private source range.
 */
export const WORKSPACE_UNIT_COLUMNS = {
  id: true,
  path: true,
  language: true,
  kind: true,
  name: true,
  startLine: true,
  endLine: true,
  changeType: true,
  changedLineCount: true,
  depth: true,
  relatedRanges: true,
  stableKey: true,
  requiresReReview: true,
  currentBlobId: true,
  previousBlobId: true,
  startByte: true,
  endByte: true,
  previousStartByte: true,
  previousEndByte: true,
} as const;

/** The concept columns the review workspace renders and orders by. */
export const WORKSPACE_CONCEPT_COLUMNS = {
  id: true,
  stableKey: true,
  title: true,
  rationale: true,
  reviewOrder: true,
  changedLineCount: true,
  fileCount: true,
  oversized: true,
} as const;

/**
 * Narrows a whole-file context to what locates and labels its source.
 *
 * File contexts are never reviewed on their own; the reader only finds them
 * by path and downloads the file text they point at.
 */
export function workspaceFileContext<
  Context extends {
    id: string;
    path: string;
    language: string;
    changeType: string;
    currentBlobId: string | null;
    previousBlobId: string | null;
    startByte: number;
    endByte: number;
    previousStartByte: number | null;
    previousEndByte: number | null;
    source: string;
    previousSource: string | null;
  },
>(context: Context) {
  return {
    id: context.id,
    path: context.path,
    language: context.language,
    changeType: context.changeType as Context["changeType"],
    currentBlobId: context.currentBlobId,
    previousBlobId: context.previousBlobId,
    startByte: context.startByte,
    endByte: context.endByte,
    previousStartByte: context.previousStartByte,
    previousEndByte: context.previousEndByte,
    source: context.source,
    previousSource: context.previousSource,
  };
}

/**
 * Presents stored units without their source ranges.
 *
 * The workspace payload is embedded in the review document, so the sources
 * stay out of it and the client downloads the ranges it is about to show
 * from the authorized source endpoint.
 */
export function unitsWithoutSource<Unit>(units: Unit[]) {
  return units.map((unit) => ({
    ...unit,
    source: "",
    previousSource: null as string | null,
  }));
}
