import { randomUUID } from "node:crypto";
import { aiJobs, aiReviewFindings, aiReviewItems } from "@/drizzle/schema";
import { CURRENT_AI_AGENT_VERSION } from "~/server/ai/service";
import { db } from "~/server/db";
import { sealVaultSecret } from "~/server/security/vault";

/** Records a completed AI review of a snapshot and what it found. */
export async function createAiReviewFixture(input: {
  workspaceId: string;
  pullRequestId: string;
  snapshotId: string;
  userId: string;
  automatic?: boolean;
  terminalState?: "complete" | "partial";
  findings?: { severity: "critical" | "high" | "low"; title: string }[];
}) {
  const path = "src/a.ts";
  const { workspaceId } = input;
  const jobId = randomUUID();
  const childJobId = randomUUID();
  const job = {
    workspaceId,
    pullRequestId: input.pullRequestId,
    snapshotId: input.snapshotId,
    userId: input.userId,
    agentVersion: CURRENT_AI_AGENT_VERSION,
    provider: "openrouter",
    model: "test",
  };
  await db.insert(aiJobs).values({
    ...job,
    id: jobId,
    kind: "review",
    automatic: input.automatic ?? false,
    status: "completed",
    deepReviewTerminalState: input.terminalState ?? "complete",
  });
  await db.insert(aiJobs).values({
    ...job,
    id: childJobId,
    kind: "review_file",
    parentJobId: jobId,
  });
  const [item] = await db
    .insert(aiReviewItems)
    .values({
      workspaceId,
      parentJobId: jobId,
      childJobId,
      path,
      changeType: "added",
      fingerprint: "f".repeat(64),
      state: "completed",
    })
    .returning({ id: aiReviewItems.id });
  if (!item) throw new Error("Review item missing");
  const findingIds: string[] = [];
  for (const { severity, title } of input.findings ?? []) {
    const id = randomUUID();
    await db.insert(aiReviewFindings).values({
      id,
      itemId: item.id,
      jobId: childJobId,
      workspaceId,
      path,
      severity,
      category: "bug",
      state: "anchored",
      startLine: 1,
      endLine: 1,
      encryptedContent: await sealVaultSecret(
        { workspaceId, recordId: id, provider: "ai-review-finding" },
        JSON.stringify({ title, body: "Why", existingCode: "1" }),
      ),
    });
    findingIds.push(id);
  }
  return { jobId, findingIds };
}
