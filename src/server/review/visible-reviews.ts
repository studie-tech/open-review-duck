import { and, eq, inArray, or } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { aiJobs, workspaceMembers } from "@/drizzle/schema";

/**
 * Matches the AI jobs whose results a person may read and act on.
 *
 * Those are the ones they started, and the automatic reviews of every
 * workspace they belong to. Only the person a review runs as may stop it, so
 * cancelling matches on that person instead.
 */
export function visibleReviews(userId: string) {
  return or(
    and(eq(aiJobs.automatic, false), eq(aiJobs.userId, userId)),
    and(
      eq(aiJobs.automatic, true),
      inArray(
        aiJobs.workspaceId,
        new QueryBuilder()
          .select({ workspaceId: workspaceMembers.workspaceId })
          .from(workspaceMembers)
          .where(eq(workspaceMembers.userId, userId)),
      ),
    ),
  );
}
