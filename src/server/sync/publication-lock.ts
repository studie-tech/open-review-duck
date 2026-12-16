import { sql } from "drizzle-orm";
import type { db as database } from "~/server/db";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** The review subject whose snapshots a publication lock guards. */
export interface PublishedSubject {
  repositoryId: string;
  number: number;
  externalId: string;
}

/**
 * The advisory lock a subject's snapshot publication holds:
 * `repository-branch:<monitorId>` for a monitored repository branch, whose
 * review subject carries that as its external id, and
 * `<repositoryId>:<number>` for a pull request.
 *
 * Publication, retention and the collection of unit versions all take it, so
 * a snapshot is never published from versions that are being collected, and
 * a snapshot that is being published is never weighed for retention.
 */
export function snapshotPublicationLockKey({
  repositoryId,
  number,
  externalId,
}: PublishedSubject) {
  return externalId.startsWith(repositoryBranchExternalId(""))
    ? externalId
    : `${repositoryId}:${number}`;
}

/** The external id of the review subject behind a monitored repository branch. */
export function repositoryBranchExternalId(monitorId: string) {
  return `repository-branch:${monitorId}`;
}

/**
 * Holds a publication lock, as {@link snapshotPublicationLockKey} names it,
 * until the transaction ends.
 */
export async function lockSnapshotPublication(tx: Transaction, key: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
}
