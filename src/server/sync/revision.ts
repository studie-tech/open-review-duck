/** Checks whether a prepared snapshot can satisfy a metadata-only synchronization. */
export function reviewSnapshotCanBeReused(
  snapshot: {
    analysisVersion: number;
    baseSha: string;
    createdAt: Date;
    headSha: string;
  },
  remote: { baseSha: string; headSha: string },
  currentAnalysisVersion: number,
  retentionCutoff: Date,
) {
  return (
    snapshot.headSha === remote.headSha &&
    snapshot.baseSha === remote.baseSha &&
    snapshot.analysisVersion === currentAnalysisVersion &&
    snapshot.createdAt >= retentionCutoff
  );
}

/** Rejects partial provider responses before they can become review snapshots. */
export function assertCompleteChangedFileSet(
  remote: {
    additions: number;
    deletions: number;
    changedFiles: number;
  },
  receivedFileCount: number,
) {
  if (
    (remote.changedFiles > 0 && receivedFileCount < remote.changedFiles) ||
    (receivedFileCount === 0 && remote.additions + remote.deletions > 0)
  ) {
    throw new Error(
      `The provider returned ${receivedFileCount} of ${remote.changedFiles || "an unknown number of"} changed files; refusing to prepare an incomplete review`,
    );
  }
}

/**
 * Decides what a pull request that moved during its analysis still needs.
 *
 * With follow-ups, only new commits ask for another analysis: a target
 * branch that moves faster than one analysis would otherwise keep every open
 * pull request analyzing, and the state check reads a moved base like any
 * other revision change. Without them, any move is retried at once.
 */
export function revisionAfterAnalysis(
  analyzed: { headSha: string; baseSha: string },
  latest: { headSha: string; baseSha: string },
  options: { followUps: boolean },
): "current" | "follow-up" | "retry" {
  if (options.followUps) {
    return latest.headSha === analyzed.headSha ? "current" : "follow-up";
  }
  return latest.headSha === analyzed.headSha &&
    latest.baseSha === analyzed.baseSha
    ? "current"
    : "retry";
}
