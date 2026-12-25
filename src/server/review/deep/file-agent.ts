import "server-only";

import type { ModelMessage } from "@ai-sdk/provider-utils";
import { generateText, stepCountIs, type ToolSet } from "ai";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  aiJobEvidence,
  aiJobs,
  aiJobToolCalls,
  aiReviewFindings,
  aiReviewItems,
  managedAiModels,
  pullRequests,
} from "@/drizzle/schema";
import type { AiPromptKey } from "~/config/ai-prompt-catalog";
import { env } from "~/env";
import { createBoundedSemaphore } from "~/lib/concurrency";
import { explanationChangedLineRanges } from "~/server/ai/change-scope";
import {
  executeDurableToolCall,
  loadAiMessages,
  persistAiMessage,
} from "~/server/ai/durable-state";
import { resolveAiModel } from "~/server/ai/models";
import {
  deepReviewPromptBodies,
  loadAiPromptBodies,
} from "~/server/ai/prompt-store";
import {
  boundedTurnOutput,
  estimatePendingInputTokens,
} from "~/server/ai/turn-guards";
import { accumulateAiUsage, providerUsage } from "~/server/ai/usage";
import type { db as database } from "~/server/db";
import { observeOperation } from "~/server/observability/sentry";
import {
  applicableRepositoryRules,
  repositoryRulebookText,
} from "~/server/repo-reviews/rules";
import { createDeepReviewContext, type DeepReviewContext } from "./context";
import {
  classifyReviewItemError,
  type DeepReviewItemState,
  type ReviewFailureClass,
} from "./coverage";
import {
  type DeepReviewToolExecutor,
  deepReviewFileFinished,
  deepReviewFileTools,
} from "./file-tools";
import { deepReviewTreeLockKey } from "./finalize";
import {
  type RunHalt,
  RunHaltedError,
  withTransientRetry,
} from "./provider-retry";
import { sanitizeReason } from "./redaction";
import {
  DEEP_REVIEW_PLAN_MAX_CHECKPOINTS,
  type DeepReviewLineRange,
  type DeepReviewPlanCheckpoint,
  planUserPrompt,
  type ScoutPromptInput,
  scoutUserPrompt,
  surveyUserPrompt,
} from "./review-prompts";
import { resolveRulebooks } from "./rulebooks";
import {
  deepReviewSurveyFinished,
  deepReviewSurveyPromptInput,
  deepReviewSurveyTools,
  validateDeepReviewSurveyFindings,
} from "./survey";
import { deepReviewValidationModel, validateFileFindings } from "./validate";

type Database = typeof database;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type ReviewJob = typeof aiJobs.$inferSelect;
type ReviewItem = typeof aiReviewItems.$inferSelect;

/**
 * How many durable model turns one file scout may take.
 *
 * The workflow drives the loop rather than the agent so that each turn is its
 * own durable step: a crashed process resumes at the turn boundary instead of
 * restarting the file.
 */
export const DEEP_REVIEW_FILE_MAX_TURNS = env.DEEP_REVIEW_FILE_MAX_TURNS;

/**
 * The changed-line count above which a file earns a pre-scan planning call.
 *
 * The gate improves the result rather than saving a call: a severity-biased
 * plan over a three-line change has nothing to rank, and its output is noise
 * the scout then has to discount.
 */
const DEEP_REVIEW_PLAN_LINE_THRESHOLD = env.DEEP_REVIEW_PLAN_LINE_THRESHOLD;

/**
 * Concurrent tool bodies per file scout.
 *
 * The runtime pool floor is derived from this, so a scout's widest wave of
 * statements never has to queue behind itself; a fan-out that runs several
 * scouts in one process multiplies it and wants `DATABASE_POOL_MAX` raised.
 */
const DEEP_REVIEW_TOOL_SLOTS = env.DEEP_REVIEW_TOOL_SLOTS;

/** The reason recorded on an item whose scout used every turn it was given. */
const TURN_LIMIT_REASON = "turn_limit";

/** The reason recorded when a token or cost cap forced the last-turn closer. */
const TOKEN_LIMIT_CLOSE_REASON = "token_limit";

/** How much of one revision may be inlined into the scout's first prompt. */
const MAX_PROMPT_SOURCE_BYTES = 512_000;

/** The pre-scan plan returns five short checkpoints, never a document. */
const PLAN_MAX_OUTPUT_TOKENS = 1_500;

const MAX_TURN_TIMEOUT_MS = 120_000;

/** Output room for a forced closing turn after the run token cap is spent. */
const CLOSING_TURN_MAX_OUTPUT_TOKENS = 4_000;

const planResponseSchema = z.object({
  checkpoints: z
    .array(
      z.object({
        focus: z.string().min(1).max(500),
        lines: z.string().min(1).max(64),
        why: z.string().min(1).max(1_000),
      }),
    )
    .max(64),
});

interface DeepReviewRunLimits {
  maxToolCalls: number;
  maxSourceBytes: number;
  maxDurationMs: number;
}

/** What the whole review tree has spent, not what one child has spent. */
interface DeepReviewRunUsage {
  toolCalls: number;
  sourceBytes: number;
  consumedTokens: number;
  consumedMicroUsd: number;
}

export interface DeepReviewRunGateInput {
  parent: Pick<
    ReviewJob,
    | "startedAt"
    | "cancelledAt"
    | "status"
    | "reservedInputTokens"
    | "reservedOutputTokens"
    | "reservedMicroUsd"
  >;
  usage: DeepReviewRunUsage;
  now?: number;
  limits?: Partial<DeepReviewRunLimits>;
}

export interface DeepReviewRunStop {
  failureClass: ReviewFailureClass;
  reason: string;
  /**
   * A token or cost ceiling can still harvest findings from a file that
   * already investigated. Cancellation and timeouts cannot.
   */
  allowClosingTurn?: boolean;
}

export interface ExecuteReviewFileTurnInput {
  childJobId: string;
  turnIndex: number;
  /** Defaults to `DEEP_REVIEW_FILE_MAX_TURNS`; the last turn closes the item. */
  maxTurns?: number;
  /** Injected by tests; production shares one context across the whole run. */
  context?: DeepReviewContext;
}

export interface ReviewFileTurnResult {
  done: boolean;
  state: DeepReviewItemState;
  itemId: string;
  path: string;
  failureClass: ReviewFailureClass | null;
  reason: string | null;
}

interface CloseItemInput {
  job: ReviewJob;
  item: ReviewItem;
  state: Extract<DeepReviewItemState, "completed" | "failed">;
  failureClass?: ReviewFailureClass;
  reason?: string | null;
  error?: string;
}

interface AgentTurnInput {
  job: ReviewJob;
  parent: ReviewJob;
  item: ReviewItem;
  usage: DeepReviewRunUsage;
  turnIndex: number;
  maxTurns: number;
  repository: DeepReviewContext;
  prompts: Record<AiPromptKey, string>;
  /** The run's token cap is spent; this file still has a transcript to close. */
  forceClose?: boolean;
}

interface AgentToolInput {
  execute: DeepReviewToolExecutor;
  sourceBytesRead: number;
  readPaths: readonly string[];
  reportedFindings: number;
  onFinish: () => void;
}

/**
 * The two things a durable review agent differs by: its prompt and its tools.
 *
 * Everything else — the transcript, the tool-call ledger, the budget, the
 * terminal transitions — is identical for a file scout and for the whole-pull-
 * request survey, and duplicating it would be duplicating the parts that are
 * subtle.
 */
interface DeepReviewAgent {
  systemPrompt: string;
  operation: string;
  buildPrompt(): Promise<ModelMessage>;
  buildTools(input: AgentToolInput): ToolSet;
  isFinished(): Promise<boolean>;
  /** Anchors and gates what the agent reported, before the item closes. */
  settle(): Promise<void>;
}

/**
 * Reports whether a file already spoke, so a token-cap stop has something to
 * harvest. A prompt-only transcript has no findings to extract.
 */
function transcriptHasInvestigation(messages: readonly ModelMessage[]) {
  return messages.some((message) => message.role !== "user");
}

/**
 * Reads what the whole review tree has spent so far.
 *
 * Every ceiling in `env` is written per job, and a fan-out would multiply each
 * one by the width of the run. The aggregate is over the children because the
 * parent makes no model calls and reads no source of its own.
 */
async function readDeepReviewRunUsage(
  db: Database,
  parentJobId: string,
): Promise<DeepReviewRunUsage> {
  const [[tools], [evidence], [spend]] = await Promise.all([
    db
      .select({ calls: sql<string>`count(*)` })
      .from(aiJobToolCalls)
      .innerJoin(aiJobs, eq(aiJobToolCalls.jobId, aiJobs.id))
      .where(eq(aiJobs.parentJobId, parentJobId)),
    db
      .select({
        bytes: sql<string>`coalesce(sum(${aiJobEvidence.endByte} - ${aiJobEvidence.startByte}), 0)`,
      })
      .from(aiJobEvidence)
      .innerJoin(aiJobs, eq(aiJobEvidence.jobId, aiJobs.id))
      .where(eq(aiJobs.parentJobId, parentJobId)),
    db
      .select({
        tokens: sql<string>`coalesce(sum(greatest(${aiJobs.totalTokens}, ${aiJobs.inputTokens} + ${aiJobs.outputTokens})), 0)`,
        microUsd: sql<string>`coalesce(sum(${aiJobs.actualMicroUsd}), 0)`,
      })
      .from(aiJobs)
      .where(eq(aiJobs.parentJobId, parentJobId)),
  ]);
  return {
    toolCalls: Number(tools?.calls ?? 0),
    sourceBytes: Number(evidence?.bytes ?? 0),
    consumedTokens: Number(spend?.tokens ?? 0),
    consumedMicroUsd: Number(spend?.microUsd ?? 0),
  };
}

/**
 * Decides whether the run may spend another turn, before it spends one.
 *
 * Cancellation and the wall clock are read from the parent because children
 * carry neither: the parent holds the run's only `workflowRunId`, and its
 * `startedAt` is the one anchor that does not hand every file its own thirty
 * minutes. The remaining ceilings are per job in `env`, so they are compared
 * against tree totals rather than this child's own.
 */
export function deepReviewRunStop(
  input: DeepReviewRunGateInput,
): DeepReviewRunStop | null {
  const { parent, usage } = input;
  const now = input.now ?? Date.now();
  const maxToolCalls = input.limits?.maxToolCalls ?? env.AI_MAX_TOOL_CALLS;
  const maxSourceBytes =
    input.limits?.maxSourceBytes ?? env.AI_MAX_SOURCE_BYTES;
  const maxDurationMs = input.limits?.maxDurationMs ?? env.AI_MAX_DURATION_MS;
  if (parent.cancelledAt || parent.status === "cancelled") {
    return {
      failureClass: "cancelled",
      reason: "The review was cancelled before this file was reviewed.",
    };
  }
  if (parent.startedAt && now - parent.startedAt.getTime() >= maxDurationMs) {
    return {
      failureClass: "timeout",
      reason:
        "The review reached its time limit before this file was reviewed.",
    };
  }
  if (usage.toolCalls >= maxToolCalls) {
    return {
      failureClass: "tool_limit",
      reason:
        "The review reached its tool-call limit before this file was reviewed.",
    };
  }
  if (usage.sourceBytes >= maxSourceBytes) {
    return {
      failureClass: "budget",
      reason:
        "The review reached its source-exposure limit before this file was reviewed.",
    };
  }
  const reservedTokens =
    parent.reservedInputTokens + parent.reservedOutputTokens;
  if (reservedTokens > 0 && usage.consumedTokens >= reservedTokens) {
    return {
      failureClass: "budget",
      reason:
        "The review reached its token limit before this file was reviewed.",
      allowClosingTurn: true,
    };
  }
  if (
    parent.reservedMicroUsd > 0 &&
    usage.consumedMicroUsd >= parent.reservedMicroUsd
  ) {
    return {
      failureClass: "budget",
      reason:
        "The review reached its cost reservation before this file was reviewed.",
      allowClosingTurn: true,
    };
  }
  return null;
}

/**
 * Executes exactly one durable model turn for one file of a deep review.
 *
 * Everything a file can do wrong is caught here and recorded on that file's
 * item: a provider error, a malformed response, a missing revision. The run
 * keeps going, because a fan-out in which one file's failure fails the review
 * is strictly worse than the single-agent reviewer it replaces.
 */
export async function executeReviewFileTurn(
  db: Database,
  input: ExecuteReviewFileTurnInput,
): Promise<ReviewFileTurnResult> {
  return await executeDeepReviewTurn(db, input, "file");
}

/**
 * Executes one durable model turn of the whole-pull-request survey.
 *
 * The survey is one more child of the same run, with its own coverage item, so
 * it is bounded, resumed, gated and swept by exactly the machinery the file
 * agents are: a survey that never runs is a swept item, not a silent absence.
 */
export async function executeReviewSurveyTurn(
  db: Database,
  input: ExecuteReviewFileTurnInput,
): Promise<ReviewFileTurnResult> {
  return await executeDeepReviewTurn(db, input, "survey");
}

/**
 * The instruction that closes a file, sent only on the agent's last turn.
 *
 * Investigation is open-ended and the model will always find one more thing
 * worth reading, so the turn budget alone does not produce a conclusion. This
 * says the budget is spent and pairs with a tool set that can only conclude.
 * A run that hit its token cap reuses this closer rather than a second
 * extractor: the transcript is already the evidence, and `report_finding`
 * is already the persistence path.
 */
/**
 * Narrows a tool set to the calls that can end a file's review.
 *
 * Removing the investigation tools on the last turn is what makes the closing
 * instruction binding rather than advisory.
 */
function closingTools(tools: ToolSet): ToolSet {
  return Object.fromEntries(
    Object.entries(tools).filter(
      ([name]) =>
        name === "report_finding" ||
        name === "report_survey_finding" ||
        name === "finish_file" ||
        name === "finish_survey",
    ),
  );
}

/** Drives one durable turn of whichever review agent owns the child job. */
async function executeDeepReviewTurn(
  db: Database,
  input: ExecuteReviewFileTurnInput,
  kind: "file" | "survey",
): Promise<ReviewFileTurnResult> {
  const maxTurns = Math.max(1, input.maxTurns ?? DEEP_REVIEW_FILE_MAX_TURNS);
  const job = await db.query.aiJobs.findFirst({
    where: eq(aiJobs.id, input.childJobId),
  });
  if (!job) throw new Error("Deep review child job not found");
  if (!job.parentJobId) {
    throw new Error("A deep review turn requires a deep review child job");
  }
  // Both agents find their item the same way, because the survey's item is a
  // sealed row like any file's — with a sentinel path instead of a real one.
  // Everything the gate needs is keyed off the job row alone, so the four
  // lookups go out together rather than down a chain.
  const [item, parent, usage, selectedFiles] = await Promise.all([
    db.query.aiReviewItems.findFirst({
      where: eq(aiReviewItems.childJobId, job.id),
    }),
    db.query.aiJobs.findFirst({ where: eq(aiJobs.id, job.parentJobId) }),
    readDeepReviewRunUsage(db, job.parentJobId),
    db.$count(aiReviewItems, eq(aiReviewItems.parentJobId, job.parentJobId)),
  ]);
  if (!item) throw new Error("Deep review item not found for this child job");
  if (item.state !== "selected") {
    // A replay also repairs a terminal item whose child disagrees. The item is
    // the coverage record, so its terminal result is canonical.
    return await reconcileTerminalItem(db, { job, item });
  }
  if (!parent) throw new Error("Deep review parent job not found");

  // The per-job tool ceiling is shared across every file in the run, so a flat
  // limit would starve the tail of a large pull request. It scales with the
  // sealed denominator instead.
  const stop = deepReviewRunStop({
    parent,
    usage,
    limits: {
      maxToolCalls: Math.max(
        env.AI_MAX_TOOL_CALLS,
        selectedFiles * env.DEEP_REVIEW_TOOL_CALLS_PER_FILE,
      ),
    },
  });
  if (stop && !stop.allowClosingTurn) {
    return await closeItem(db, {
      job,
      item,
      state: "failed",
      failureClass: stop.failureClass,
      reason: stop.reason,
      error: stop.reason,
    });
  }
  const forceClose =
    Boolean(stop?.allowClosingTurn) &&
    transcriptHasInvestigation(await loadAiMessages(db, job));
  if (stop && !forceClose) {
    return await closeItem(db, {
      job,
      item,
      state: "failed",
      failureClass: stop.failureClass,
      reason: stop.reason,
      error: stop.reason,
    });
  }

  try {
    const prompts = await loadAiPromptBodies(db);
    const turn: AgentTurnInput = {
      job,
      parent,
      item,
      usage,
      turnIndex: input.turnIndex,
      maxTurns,
      repository: input.context ?? (await createDeepReviewContext(db, { job })),
      prompts,
      forceClose,
    };
    return await runAgentTurn(
      db,
      turn,
      kind === "survey" ? surveyAgent(db, turn) : fileScoutAgent(db, turn),
    );
  } catch (cause) {
    // The whole point of the catch: this file is now failed coverage, and the
    // other files of the run never learn that it happened.
    if (cause instanceof RunHaltedError && cause.deferToNextTurn) {
      // Nothing of this turn was recorded; the next turn's gate decides.
      return {
        done: false,
        state: "selected",
        itemId: item.id,
        path: item.path,
        failureClass: null,
        reason: null,
      };
    }
    if (cause instanceof RunHaltedError) {
      return await closeItem(db, {
        job,
        item,
        state: "failed",
        failureClass: cause.failureClass,
        reason: cause.message,
        error: cause.message,
      });
    }
    const reason = sanitizeReason(cause);
    return await closeItem(db, {
      job,
      item,
      state: "failed",
      failureClass: classifyReviewItemError(cause),
      reason,
      error: reason,
    });
  }
}

/**
 * Re-runs the run gate for a model call about to be retried.
 *
 * A retry waits, and while it waits the run can be stopped, run out of time,
 * or have its reservation spent by sibling lanes. The same gate the turn
 * passed before its first attempt is read again with fresh numbers. A stop the
 * gate would close the file for ends the retries with that stop. A budget the
 * turn's investigation no longer fits is handed back to the next durable turn,
 * whose gate decides between a closing turn and a budget failure exactly as it
 * would have before the first attempt. A closing turn is allowed to finish.
 */
async function readRetryHalt(
  db: Database,
  input: {
    parent: ReviewJob;
    closing: boolean;
    pendingInputTokens: number;
    pricing?: {
      promptNanoUsdPerToken: number;
      completionNanoUsdPerToken: number;
    };
  },
): Promise<RunHalt | null> {
  const [parent, usage, selectedFiles] = await Promise.all([
    db.query.aiJobs.findFirst({
      columns: {
        startedAt: true,
        cancelledAt: true,
        status: true,
        reservedInputTokens: true,
        reservedOutputTokens: true,
        reservedMicroUsd: true,
      },
      where: eq(aiJobs.id, input.parent.id),
    }),
    readDeepReviewRunUsage(db, input.parent.id),
    db.$count(aiReviewItems, eq(aiReviewItems.parentJobId, input.parent.id)),
  ]);
  if (!parent) return null;
  const stop = deepReviewRunStop({
    parent,
    usage,
    limits: {
      maxToolCalls: Math.max(
        env.AI_MAX_TOOL_CALLS,
        selectedFiles * env.DEEP_REVIEW_TOOL_CALLS_PER_FILE,
      ),
    },
  });
  if (stop && !stop.allowClosingTurn) return stop;
  if (input.closing) return null;
  if (stop) return { ...stop, deferToNextTurn: true };
  const budget = boundedTurnOutput({
    pendingInputTokens: input.pendingInputTokens,
    reservedTokens: parent.reservedInputTokens + parent.reservedOutputTokens,
    consumedTokens: usage.consumedTokens,
    reservedMicroUsd: parent.reservedMicroUsd,
    consumedMicroUsd: usage.consumedMicroUsd,
    pricing: input.pricing,
  });
  if (!budget.limit) return null;
  return {
    failureClass: "budget",
    reason:
      "The review reached its managed reservation before this file was reviewed.",
    deferToNextTurn: true,
  };
}

/** Runs the model for one turn and records whatever it settles the item as. */
async function runAgentTurn(
  db: Database,
  input: AgentTurnInput,
  agent: DeepReviewAgent,
): Promise<ReviewFileTurnResult> {
  const { job, parent, item, usage, turnIndex, maxTurns, forceClose } = input;
  await db
    .update(aiJobs)
    .set({
      status: "running",
      startedAt: job.startedAt ?? new Date(),
      progress: Math.min(
        95,
        Math.max(1, Math.floor((turnIndex / maxTurns) * 100)),
      ),
    })
    .where(eq(aiJobs.id, job.id));

  let messages = await loadAiMessages(db, job);
  if (messages.length === 0) {
    await persistAiMessage(db, job, 0, await agent.buildPrompt());
    // Re-read rather than trusting the value just built: the insert ignores a
    // conflict, so a racing attempt's prompt may be the stored one, and the
    // turn has to send exactly what the transcript holds.
    messages = await loadAiMessages(db, job);
  }

  const resolved = await resolveAiModel(db, {
    workspaceId: job.workspaceId,
    provider: job.provider ?? "",
    model: job.model ?? "",
  });
  const reservedTokens =
    parent.reservedInputTokens + parent.reservedOutputTokens;
  const pricing =
    parent.reservedMicroUsd > 0 && job.model
      ? await db.query.managedAiModels.findFirst({
          columns: {
            promptNanoUsdPerToken: true,
            completionNanoUsdPerToken: true,
          },
          where: eq(managedAiModels.modelId, job.model),
        })
      : undefined;
  const turnBudget = boundedTurnOutput({
    pendingInputTokens: estimatePendingInputTokens(
      messages,
      agent.systemPrompt,
    ),
    reservedTokens,
    consumedTokens: usage.consumedTokens,
    reservedMicroUsd: parent.reservedMicroUsd,
    consumedMicroUsd: usage.consumedMicroUsd,
    pricing,
  });
  // Same closer as a last turn: the cap forbids more investigation, not
  // report_finding / finish_file. The run-level token stop and this remaining-
  // budget gate are one policy, checked where each has its numbers.
  const tokenCapClose =
    Boolean(forceClose) ||
    Boolean(turnBudget.limit && transcriptHasInvestigation(messages));
  if (turnBudget.limit && !tokenCapClose) {
    const reason =
      "The review reached its managed reservation before this file was reviewed.";
    return await closeItem(db, {
      job,
      item,
      state: "failed",
      failureClass: "budget",
      reason,
      error: reason,
    });
  }

  const semaphore = createBoundedSemaphore(DEEP_REVIEW_TOOL_SLOTS);
  // The last turn exposes conclusion tools only so investigation cannot consume
  // the remaining budget without terminating the item.
  const finalTurn = tokenCapClose || turnIndex + 1 >= maxTurns;
  let finished = false;
  const allTools = agent.buildTools({
    execute: (invocation) =>
      semaphore.run(() =>
        executeDurableToolCall(db, job, turnIndex, {
          ...invocation,
          sanitizeError: sanitizeReason,
        }),
      ),
    // Charged against the tree, not this child: the byte ceiling bounds how
    // much of the repository one review exposes, however many agents read it.
    sourceBytesRead: usage.sourceBytes,
    readPaths: await readDistinctPaths(db, job.id),
    reportedFindings: await countReportedFindings(db, item.id),
    onFinish: () => {
      finished = true;
    },
  });

  const tools = finalTurn ? closingTools(allTools) : allTools;
  const result = await observeOperation(agent.operation, "ai.model", () =>
    withTransientRetry(
      () =>
        generateText({
          model: resolved.model,
          system: agent.systemPrompt,
          messages: finalTurn
            ? [
                ...messages,
                {
                  role: "user" as const,
                  content: input.prompts["deep_review.final_turn"],
                },
              ]
            : messages,
          tools,
          stopWhen: stepCountIs(1),
          maxRetries: 0,
          maxOutputTokens: turnBudget.limit
            ? CLOSING_TURN_MAX_OUTPUT_TOKENS
            : turnBudget.maxOutputTokens,
          timeout: Math.min(MAX_TURN_TIMEOUT_MS, env.AI_MAX_DURATION_MS),
          providerOptions: resolved.providerOptions,
          telemetry: { isEnabled: false },
        }),
      {
        halted: () =>
          readRetryHalt(db, {
            parent,
            closing: finalTurn,
            pendingInputTokens: estimatePendingInputTokens(
              messages,
              agent.systemPrompt,
            ),
            pricing: pricing ?? undefined,
          }),
      },
    ),
  );
  const sequenceStart = messages.length;
  for (const [offset, message] of result.responseMessages.entries()) {
    await persistAiMessage(db, job, sequenceStart + offset, message);
  }
  await accumulateAiUsage(db, job.id, providerUsage(result));

  // The callback fires only for a freshly executed tool body, so a replayed
  // step has to read the durable tool-call row to learn the agent is finished.
  if (finished || (await agent.isFinished())) {
    await agent.settle();
    return await closeItem(db, { job, item, state: "completed" });
  }
  if (finalTurn) {
    // The item was reviewed for its whole budget and its findings are already
    // persisted, so this is covered rather than failed — but the run records
    // that the agent never declared itself done.
    await agent.settle();
    return await closeItem(db, {
      job,
      item,
      state: "completed",
      reason: tokenCapClose ? TOKEN_LIMIT_CLOSE_REASON : TURN_LIMIT_REASON,
    });
  }
  return {
    done: false,
    state: "selected",
    itemId: item.id,
    path: item.path,
    failureClass: null,
    reason: null,
  };
}

/**
 * Describes the per-file scout: its prompt, its tools and its validation.
 *
 * Validation runs before the item closes rather than in a later pass, because
 * a finding left in `submitted` is never ranked and therefore never surfaced,
 * and because everything anchoring needs is already assembled here.
 */
function fileScoutAgent(db: Database, input: AgentTurnInput): DeepReviewAgent {
  const { job, item, repository } = input;
  return {
    systemPrompt:
      input.parent.reviewScope === "repository_snapshot"
        ? input.prompts["deep_review.scout.system_repository"]
        : input.prompts["deep_review.scout.system"],
    operation: "ai.deep-review-file-turn",
    buildPrompt: () => buildScoutPrompt(db, input),
    buildTools: (tools) =>
      deepReviewFileTools({
        db,
        job,
        item: { id: item.id, path: item.path },
        repository,
        execute: tools.execute,
        sourceBytesRead: tools.sourceBytesRead,
        readPaths: tools.readPaths,
        reportedFindings: tools.reportedFindings,
        onFinishFile: tools.onFinish,
      }),
    isFinished: () => deepReviewFileFinished(db, job.id),
    settle: () => validateReviewedFile(db, input),
  };
}

/** Describes the whole-pull-request survey agent and its distinct tool set. */
function surveyAgent(db: Database, input: AgentTurnInput): DeepReviewAgent {
  const { job, item, repository } = input;
  return {
    systemPrompt:
      input.parent.reviewScope === "repository_snapshot"
        ? input.prompts["deep_review.survey.system_repository"]
        : input.prompts["deep_review.survey.system"],
    operation: "ai.deep-review-survey-turn",
    buildPrompt: async () => {
      const promptInput = await deepReviewSurveyPromptInput(db, {
        job,
        parentJobId: input.parent.id,
        repository,
      });
      const repositoryRules = (input.parent.reviewRules ?? []).filter(
        (rule) =>
          rule.scope === "repository" &&
          repository
            .changedFiles()
            .some(
              ({ path }) =>
                applicableRepositoryRules([rule], path, "repository").length >
                0,
            ),
      );
      return {
        role: "user",
        content: surveyUserPrompt(
          {
            ...promptInput,
            reviewScope:
              input.parent.reviewScope === "repository_snapshot"
                ? "repository_snapshot"
                : "pull_request",
            reviewChecklist:
              input.parent.reviewPurpose === "compliance"
                ? repositoryRulebookText(repositoryRules)
                : undefined,
          },
          deepReviewPromptBodies(input.prompts),
        ),
      };
    },
    buildTools: (tools) =>
      deepReviewSurveyTools({
        db,
        job,
        itemId: item.id,
        repository,
        execute: tools.execute,
        sourceBytesRead: tools.sourceBytesRead,
        readPaths: tools.readPaths,
        reportedFindings: tools.reportedFindings,
        onFinishSurvey: tools.onFinish,
      }),
    isFinished: () => deepReviewSurveyFinished(db, job.id),
    settle: async () => {
      await validateDeepReviewSurveyFindings(db, {
        job,
        itemId: item.id,
        repository,
      });
    },
  };
}

/**
 * Anchors, gates and refutes everything one file's scout reported.
 *
 * Failing here fails the file rather than the run, and that is the honest
 * outcome: an unvalidated finding has no position and no grounding, so the file
 * is not covered even though its scout finished.
 */
async function validateReviewedFile(db: Database, input: AgentTurnInput) {
  const { job, item, repository } = input;
  const changed = repository.changedFile(item.path);
  const current = await repository.readFile(item.path, MAX_PROMPT_SOURCE_BYTES);
  const previous = await repository.readPreviousSource(item.path);
  const currentSource = current?.source ?? null;
  const previousSource = previous ?? null;
  const evidence = await db
    .select({
      id: aiJobEvidence.id,
      sourceBlobId: aiJobEvidence.sourceBlobId,
      startLine: aiJobEvidence.startLine,
      endLine: aiJobEvidence.endLine,
    })
    .from(aiJobEvidence)
    .where(eq(aiJobEvidence.jobId, job.id));
  await validateFileFindings(db, {
    item: { id: item.id, path: item.path },
    job: { id: job.id, workspaceId: job.workspaceId },
    currentSource,
    previousSource,
    changedRanges: fileChangedRanges(
      item.changeType,
      currentSource,
      previousSource,
      input.parent.reviewScope,
    ),
    previousChangedRanges:
      item.changeType === "deleted"
        ? fileChangedRanges(
            "added",
            previousSource,
            null,
            input.parent.reviewScope,
          )
        : undefined,
    units: (await repository.units())
      .filter((unit) => unit.path === item.path)
      .map((unit) => ({
        id: unit.id,
        path: unit.path,
        startLine: unit.startLine,
        endLine: unit.endLine,
      })),
    evidence,
    currentBlobId: changed?.currentBlob?.id ?? current?.blob.id ?? null,
    previousBlobId: changed?.previousBlob?.id ?? null,
    // A refutation must cite a path this pull request changed, so the changed
    // set — not the whole revision tree — is what makes a citation verifiable.
    snapshotPaths: repository.changedFiles().map((file) => file.path),
    model: deepReviewValidationModel(db, job),
    promptBodies: deepReviewPromptBodies(input.prompts),
    relocateSystemPrompt: input.prompts["deep_review.relocate.system"],
    refuteSystemPrompt: input.prompts["deep_review.refute.system"],
  });
}

/** Builds the first reviewer message, planning first when the file is large. */
async function buildScoutPrompt(
  db: Database,
  input: AgentTurnInput,
): Promise<ModelMessage> {
  const { job, item, repository } = input;
  const pullRequest = await db.query.pullRequests.findFirst({
    where: eq(pullRequests.id, job.pullRequestId),
  });
  if (!pullRequest) throw new Error("Deep review pull request not found");
  const current = await repository.readFile(item.path, MAX_PROMPT_SOURCE_BYTES);
  const previous = await repository.readPreviousSource(item.path);
  const currentSource = current?.source ?? null;
  const previousSource = previous ?? null;
  const promptInput: ScoutPromptInput = {
    path: item.path,
    changeType: item.changeType,
    rulebookText:
      input.parent.reviewPurpose === "compliance"
        ? repositoryRulebookText(
            applicableRepositoryRules(
              input.parent.reviewRules,
              item.path,
              "file",
            ),
          )
        : resolveRulebooks(item.path).text,
    currentSource,
    previousSource,
    changedRanges: fileChangedRanges(
      item.changeType,
      currentSource,
      previousSource,
      input.parent.reviewScope,
    ),
    unitManifest: (await repository.units())
      .filter((unit) => unit.path === item.path)
      .map((unit) => ({
        name: unit.name,
        kind: unit.kind,
        startLine: unit.startLine,
        endLine: unit.endLine,
      })),
    pullRequest: {
      title: pullRequest.title,
      description: pullRequest.description,
      sourceBranch: pullRequest.sourceBranch,
      targetBranch: pullRequest.targetBranch,
    },
    reviewScope:
      input.parent.reviewScope === "repository_snapshot"
        ? "repository_snapshot"
        : "pull_request",
  };
  const [guidelines, learnings] =
    input.parent.reviewScope === "repository_snapshot"
      ? []
      : await Promise.all([
          repository.guidelines(item.path),
          repository.learnings(item.path),
        ]);
  const planCheckpoints =
    item.changedLineCount >= DEEP_REVIEW_PLAN_LINE_THRESHOLD
      ? await resolvePlanCheckpoints(db, input, promptInput)
      : undefined;
  return {
    role: "user",
    content: scoutUserPrompt(
      { ...promptInput, guidelines, learnings, planCheckpoints },
      deepReviewPromptBodies(input.prompts),
    ),
  };
}

/**
 * Runs the stateless pre-scan plan, degrading to no plan on any failure.
 *
 * The plan ranks risk inside one file; it never bounds what the scout reviews.
 * Losing it therefore costs prioritization and nothing else, which is why every
 * failure path here returns the sentinel instead of failing the file.
 */
async function resolvePlanCheckpoints(
  db: Database,
  input: AgentTurnInput,
  promptInput: ScoutPromptInput,
): Promise<readonly DeepReviewPlanCheckpoint[] | undefined> {
  const { job, parent, usage } = input;
  try {
    const planSystemPrompt =
      parent.reviewScope === "repository_snapshot"
        ? input.prompts["deep_review.plan.system_repository"]
        : input.prompts["deep_review.plan.system"];
    const resolved = await resolveAiModel(db, {
      workspaceId: job.workspaceId,
      provider: job.provider ?? "",
      model: job.model ?? "",
    });
    const budget = boundedTurnOutput({
      pendingInputTokens: estimatePendingInputTokens(
        promptInput,
        planSystemPrompt,
      ),
      reservedTokens: parent.reservedInputTokens + parent.reservedOutputTokens,
      consumedTokens: usage.consumedTokens,
      reservedMicroUsd: parent.reservedMicroUsd,
      consumedMicroUsd: usage.consumedMicroUsd,
    });
    if (budget.limit) return undefined;
    const result = await observeOperation(
      "ai.deep-review-file-plan",
      "ai.model",
      () =>
        generateText({
          model: resolved.model,
          system: planSystemPrompt,
          prompt: planUserPrompt(
            promptInput,
            deepReviewPromptBodies(input.prompts),
          ),
          maxRetries: 0,
          maxOutputTokens: Math.min(
            PLAN_MAX_OUTPUT_TOKENS,
            budget.maxOutputTokens,
          ),
          timeout: Math.min(MAX_TURN_TIMEOUT_MS, env.AI_MAX_DURATION_MS),
          providerOptions: resolved.providerOptions,
          telemetry: { isEnabled: false },
        }),
    );
    await accumulateAiUsage(db, job.id, providerUsage(result));
    return parsePlanCheckpoints(result.text);
  } catch {
    return undefined;
  }
}

/** Reads the plan response, tolerating a fence the contract does not ask for. */
export function parsePlanCheckpoints(
  text: string,
): readonly DeepReviewPlanCheckpoint[] | undefined {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return undefined;
  }
  const response = planResponseSchema.safeParse(parsed);
  if (!response.success) return undefined;
  const checkpoints = response.data.checkpoints.slice(
    0,
    DEEP_REVIEW_PLAN_MAX_CHECKPOINTS,
  );
  return checkpoints.length > 0 ? checkpoints : undefined;
}

/**
 * Derives the changed current-revision lines of a whole file.
 *
 * `explanationChangedLineRanges` takes a unit, so a file is expressed as the
 * pseudo-unit spanning it. A deleted file has no current revision to point at,
 * and the prompt's change-type guidance is what tells that scout to quote the
 * previous one instead.
 */
export function fileChangedRanges(
  changeType: string,
  currentSource: string | null,
  previousSource: string | null,
  reviewScope: string = "pull_request",
): DeepReviewLineRange[] {
  if (changeType === "deleted" || currentSource === null) return [];
  const lineCount = currentSource === "" ? 0 : currentSource.split("\n").length;
  if (lineCount === 0) return [];
  if (reviewScope === "repository_snapshot") {
    return [{ startLine: 1, endLine: lineCount }];
  }
  return explanationChangedLineRanges({
    changeType,
    startLine: 1,
    endLine: lineCount,
    source: currentSource,
    previousSource,
  });
}

/** Lists the paths this child has provable evidence of having read. */
async function readDistinctPaths(db: Database, jobId: string) {
  const rows = await db
    .selectDistinct({ path: aiJobEvidence.path })
    .from(aiJobEvidence)
    .where(eq(aiJobEvidence.jobId, jobId));
  return rows.map((row) => row.path);
}

/** Counts what this file already reported, so a resumed turn cannot re-fill. */
async function countReportedFindings(db: Database, itemId: string) {
  return await db.$count(aiReviewFindings, eq(aiReviewFindings.itemId, itemId));
}

/**
 * Moves one item and its child job to a terminal state atomically.
 *
 * Every tree closer takes the same advisory lock. Re-reading the item after
 * taking it lets a concurrent cancellation win without this turn overwriting
 * its failure class, while the transaction prevents either terminal write
 * from becoming visible alone.
 */
async function closeItem(
  db: Database,
  input: CloseItemInput,
): Promise<ReviewFileTurnResult> {
  const result = await db.transaction(async (tx) => {
    await lockReviewTree(tx, input.job.parentJobId);
    const [current, currentJob] = await readReviewPair(
      tx,
      input.item.id,
      input.job.id,
    );
    if (current.state !== "selected") {
      return await reconcileTerminalItemInTransaction(tx, currentJob, current);
    }

    const failureClass =
      input.state === "failed" ? (input.failureClass ?? "unknown") : null;
    const reason = input.reason ?? null;
    await tx
      .update(aiReviewItems)
      .set({ state: input.state, failureClass, reason })
      .where(eq(aiReviewItems.id, current.id));
    await writeTerminalJob(tx, input.job.id, {
      state: input.state,
      failureClass,
      error: input.error ?? null,
    });
    return terminalResult(current, input.state, failureClass, reason);
  });
  if (input.job.parentJobId) {
    await advanceParentProgress(db, input.job.parentJobId);
  }
  return result;
}

/** Repairs any persisted terminal item/child disagreement during replay. */
async function reconcileTerminalItem(
  db: Database,
  input: Pick<CloseItemInput, "job" | "item">,
): Promise<ReviewFileTurnResult> {
  const result = await db.transaction(async (tx) => {
    await lockReviewTree(tx, input.job.parentJobId);
    const [current, currentJob] = await readReviewPair(
      tx,
      input.item.id,
      input.job.id,
    );
    if (current.state !== "completed" && current.state !== "failed") {
      return terminalResult(
        current,
        current.state,
        current.failureClass,
        current.reason,
      );
    }
    return await reconcileTerminalItemInTransaction(tx, currentJob, current);
  });
  if (input.job.parentJobId) {
    await advanceParentProgress(db, input.job.parentJobId);
  }
  return result;
}

/** Makes the child agree with its canonical terminal coverage item. */
async function reconcileTerminalItemInTransaction(
  tx: Transaction,
  job: ReviewJob,
  item: ReviewItem,
): Promise<ReviewFileTurnResult> {
  if (item.state !== "completed" && item.state !== "failed") {
    return terminalResult(item, item.state, item.failureClass, item.reason);
  }
  const failureClass = item.state === "failed" ? item.failureClass : null;
  const agrees =
    job.status === (item.state === "completed" ? "completed" : "failed") ||
    (item.state === "failed" &&
      failureClass === "cancelled" &&
      job.status === "cancelled");
  if (!agrees) {
    await writeTerminalJob(tx, job.id, {
      state: item.state,
      failureClass,
      error: item.state === "failed" ? item.reason : null,
    });
  }
  return terminalResult(item, item.state, failureClass, item.reason);
}

/** Reads the pair only after its tree lock has fixed the competing writer. */
async function readReviewPair(
  tx: Transaction,
  itemId: string,
  jobId: string,
): Promise<[ReviewItem, ReviewJob]> {
  const [item, job] = await Promise.all([
    tx.query.aiReviewItems.findFirst({
      where: eq(aiReviewItems.id, itemId),
    }),
    tx.query.aiJobs.findFirst({ where: eq(aiJobs.id, jobId) }),
  ]);
  if (!item || !job) {
    throw new Error("Deep review item or child disappeared while closing");
  }
  return [item, job];
}

/** Writes the complete child terminal projection in the caller's transaction. */
async function writeTerminalJob(
  tx: Transaction,
  jobId: string,
  input: {
    state: Extract<DeepReviewItemState, "completed" | "failed">;
    failureClass: ReviewFailureClass | null;
    error: string | null;
  },
) {
  await tx
    .update(aiJobs)
    .set({
      status: input.state === "completed" ? "completed" : "failed",
      completionReason:
        input.state === "completed"
          ? "answered"
          : input.failureClass === "cancelled"
            ? "cancelled"
            : "provider_failure",
      error: input.error,
      progress: 100,
      completedAt: new Date(),
      cancelledAt: null,
    })
    .where(eq(aiJobs.id, jobId));
}

/** Serializes item closes with cancellation and finalization of the same tree. */
async function lockReviewTree(tx: Transaction, parentJobId: string | null) {
  if (!parentJobId) throw new Error("Deep review child job has no parent");
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${deepReviewTreeLockKey(parentJobId)}))`,
  );
}

/** Returns the durable item projection used by workflow replay. */
function terminalResult(
  item: ReviewItem,
  state: DeepReviewItemState,
  failureClass: ReviewFailureClass | null,
  reason: string | null,
): ReviewFileTurnResult {
  return {
    done: state !== "selected",
    state,
    itemId: item.id,
    path: item.path,
    failureClass,
    reason,
  };
}

/**
 * Advances the parent's progress as files close.
 *
 * Nothing else writes it on this path — the parent runs no turns of its own —
 * and the poll predicate the review UI uses is driven by it, so a fan-out that
 * never wrote progress would look frozen for its whole duration.
 */
async function advanceParentProgress(db: Database, parentJobId: string) {
  const [counts] = await db
    .select({
      total: sql<string>`count(*)`,
      settled: sql<string>`count(*) filter (where ${aiReviewItems.state} <> 'selected')`,
    })
    .from(aiReviewItems)
    .where(eq(aiReviewItems.parentJobId, parentJobId));
  const total = Number(counts?.total ?? 0);
  if (total === 0) return;
  const settled = Number(counts?.settled ?? 0);
  const progress = Math.min(
    95,
    Math.max(1, Math.floor((settled / total) * 95)),
  );
  await db
    .update(aiJobs)
    // Monotonic: a replayed step must never walk a progress bar backwards.
    .set({ progress: sql`greatest(${aiJobs.progress}, ${progress})` })
    .where(eq(aiJobs.id, parentJobId));
}
