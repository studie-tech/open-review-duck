import "server-only";

import { and, eq } from "drizzle-orm";
import {
  providerConnections,
  pullRequests,
  repositories,
  reviewSnapshots,
} from "@/drizzle/schema";
import type { db as database } from "~/server/db";
import { providerForConnection } from "~/server/providers/credentials";
import { classifyProviderFailure } from "~/server/providers/status-class";

/** Where an import link should take the reviewer before any sync starts. */
export type ImportLinkDestination =
  /** Already prepared: the review page brings it up to date on its own. */
  | { kind: "prepared"; pullRequestId: string }
  /** The provider confirmed there is no such pull request. */
  | { kind: "missing" }
  /** Not prepared yet, or the provider could not be asked: start a sync. */
  | { kind: "import" };

/**
 * Decides whether a linked pull request needs an import at all.
 *
 * A prepared review opens directly, because its page already follows new
 * revisions. A pull request the provider reports as missing never starts a
 * sync, so a mistyped number leaves no failed preparation behind. Any other
 * provider failure falls through to the sync, which explains it in full.
 */
export async function importLinkDestination(
  db: typeof database,
  { repositoryId, number }: { repositoryId: string; number: number },
): Promise<ImportLinkDestination> {
  const [prepared] = await db
    .select({ id: pullRequests.id })
    .from(pullRequests)
    .innerJoin(
      reviewSnapshots,
      eq(reviewSnapshots.pullRequestId, pullRequests.id),
    )
    .where(
      and(
        eq(pullRequests.repositoryId, repositoryId),
        eq(pullRequests.number, number),
      ),
    )
    .limit(1);
  if (prepared) return { kind: "prepared", pullRequestId: prepared.id };

  const [target] = await db
    .select({
      connection: providerConnections,
      externalId: repositories.externalId,
    })
    .from(repositories)
    .innerJoin(
      providerConnections,
      eq(repositories.connectionId, providerConnections.id),
    )
    .where(eq(repositories.id, repositoryId))
    .limit(1);
  if (!target) return { kind: "import" };
  try {
    const provider = await providerForConnection(db, target.connection);
    await provider.getPullRequest(target.externalId, number);
    return { kind: "import" };
  } catch (cause) {
    return classifyProviderFailure(cause) === "not_found"
      ? { kind: "missing" }
      : { kind: "import" };
  }
}
