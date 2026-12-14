import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { evalDatasets, evalResults, evalRuns } from "@/drizzle/schema";
import {
  describeEvalFailure,
  type EvalFailure,
  type EvalOutput,
} from "~/lib/evaluations";
import {
  AiModelConfigurationError,
  type ResolvedAiModel,
  resolveAiModel,
} from "~/server/ai/models";
import { db } from "~/server/db";
import { classifyEvaluationFailure } from "./failure";
import { evaluateCase } from "./runner";
import { type EvalSnapshot, openEval, sealEval } from "./store";

/** Executes one durable case and persists errors without scoring them as passes. */
export async function executeEvaluationCase(runId: string, caseId: string) {
  const run = await db.query.evalRuns.findFirst({
    where: eq(evalRuns.id, runId),
  });
  if (run?.status !== "running") return;
  const dataset = await db.query.evalDatasets.findFirst({
    where: eq(evalDatasets.id, run.datasetId),
  });
  if (!dataset) return;
  if (
    await db.query.evalResults.findFirst({
      where: and(eq(evalResults.runId, runId), eq(evalResults.caseId, caseId)),
    })
  )
    return;
  const snapshot = await openEval<EvalSnapshot>(
    dataset.workspaceId,
    runId,
    run.encryptedSnapshot,
  );
  const example = snapshot.cases.find((entry) => entry.id === caseId);
  if (!example) throw new Error("Evaluation case missing from snapshot");
  let model: ResolvedAiModel;
  try {
    model = await resolveAiModel(db, {
      workspaceId: dataset.workspaceId,
      provider: snapshot.provider,
      model: snapshot.model,
    });
  } catch (error) {
    // Anything else, such as a database outage, is retried by the workflow step.
    if (!(error instanceof AiModelConfigurationError)) throw error;
    await persistResult(
      dataset.workspaceId,
      runId,
      caseId,
      failedOutput(classifyEvaluationFailure(error, "model")),
    );
    return;
  }
  let output: EvalOutput;
  try {
    output = await evaluateCase(snapshot, example, model);
  } catch (error) {
    output = failedOutput(classifyEvaluationFailure(error, "inference"));
  }
  await persistResult(dataset.workspaceId, runId, caseId, output);
}

/** Records a case that produced no decision, keeping only its failure category. */
function failedOutput(failure: EvalFailure): EvalOutput {
  return {
    prediction: "error",
    output: describeEvalFailure(failure).title,
    failure,
    inputTokens: 0,
    outputTokens: 0,
  };
}

/** Stores one case outcome; a retried step never overwrites the first result. */
async function persistResult(
  workspaceId: string,
  runId: string,
  caseId: string,
  output: EvalOutput,
) {
  const id = randomUUID();
  await db
    .insert(evalResults)
    .values({
      id,
      runId,
      caseId,
      encryptedOutput: await sealEval(workspaceId, id, output),
    })
    .onConflictDoNothing();
}

/** Completes a run only after every captured case has a persisted outcome. */
export async function completeEvaluationRun(runId: string) {
  await db
    .update(evalRuns)
    .set({ status: "completed", completedAt: new Date() })
    .where(and(eq(evalRuns.id, runId), eq(evalRuns.status, "running")));
}

/** Records workflow failure without overwriting cancellation or completion. */
export async function failEvaluationRun(runId: string) {
  await db
    .update(evalRuns)
    .set({ status: "failed", completedAt: new Date() })
    .where(and(eq(evalRuns.id, runId), eq(evalRuns.status, "running")));
}
