/** What a monitor looked like when someone asked to check it. */
export interface RepositoryCheckStart {
  lastCheckedAt: Date | string | null;
  snapshotVersion: number | null;
}

/** The monitor fields a manual check's outcome is read from. */
export interface RepositoryCheckState {
  activeSync: unknown;
  lastCheckedAt: Date | string | null;
  lastError: string | null;
  snapshot: { version: number } | null;
}

/** How a manual repository check ended, once it has. */
export type RepositoryCheckOutcome =
  | { kind: "failed"; message: string }
  | { kind: "unchanged" }
  | { kind: "updated"; version: number };

/** Captures the state a manual check is later compared against. */
export function startRepositoryCheck(
  monitor: Pick<RepositoryCheckState, "lastCheckedAt" | "snapshot">,
): RepositoryCheckStart {
  return {
    lastCheckedAt: monitor.lastCheckedAt,
    snapshotVersion: monitor.snapshot?.version ?? null,
  };
}

/**
 * Reads the outcome of a manual check, or `undefined` while it still runs.
 *
 * Every finished check stamps a new check time, whether it produced a
 * snapshot, found the head unchanged or failed, so a changed check time with
 * no sync in flight is the signal that this check is over.
 */
export function repositoryCheckOutcome(
  start: RepositoryCheckStart,
  monitor: RepositoryCheckState,
): RepositoryCheckOutcome | undefined {
  if (monitor.activeSync) return undefined;
  if (timestamp(monitor.lastCheckedAt) === timestamp(start.lastCheckedAt)) {
    return undefined;
  }
  if (monitor.lastError) return { kind: "failed", message: monitor.lastError };
  const version = monitor.snapshot?.version ?? null;
  if (version !== null && version !== start.snapshotVersion) {
    return { kind: "updated", version };
  }
  return { kind: "unchanged" };
}

/** Compares check times that may arrive as dates or serialized strings. */
function timestamp(value: Date | string | null) {
  return value === null ? null : new Date(value).getTime();
}
