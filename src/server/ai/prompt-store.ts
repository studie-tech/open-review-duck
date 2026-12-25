import "server-only";

import { eq, isNotNull, ne, or, sql } from "drizzle-orm";
import { aiPrompts } from "@/drizzle/schema";
import {
  AI_PROMPT_CATALOG,
  AI_PROMPT_KEYS,
  type AiPromptKey,
  isAiPromptKey,
} from "~/config/ai-prompt-catalog";
import type { ReviewDuckAgentPromptBodies } from "~/config/prompts";
import type { db as database } from "~/server/db";
import type { DeepReviewPromptBodies } from "~/server/review/deep/review-prompts";
import { defaultAiPromptBodies, defaultAiPromptBody } from "./prompt-defaults";

type Database = typeof database;

/**
 * Matches the prompts an administrator has edited.
 *
 * A row that nobody has touched is a copy of the default that shipped when it
 * was written. The current default replaces it, so an improved prompt reaches
 * every installation that has not chosen its own wording. The timestamps keep
 * an edit recognizable after its author's account is deleted.
 */
const editedPrompt = or(
  isNotNull(aiPrompts.updatedByUserId),
  ne(aiPrompts.updatedAt, aiPrompts.createdAt),
);

/** Loads every prompt body: the shipped defaults with any edits applied. */
export async function loadAiPromptBodies(db: Database) {
  const rows = await db.query.aiPrompts.findMany({ where: editedPrompt });
  const bodies = defaultAiPromptBodies();
  for (const row of rows) {
    if (isAiPromptKey(row.key)) bodies[row.key] = row.body;
  }
  return bodies;
}

/** Returns one prompt to the shipped default, now and after every upgrade. */
export async function restoreAiPrompt(db: Database, key: AiPromptKey) {
  await db.delete(aiPrompts).where(eq(aiPrompts.key, key));
}

/** Persists an administrator edit for one known prompt. */
export async function saveAiPrompt(
  db: Database,
  input: { key: AiPromptKey; body: string; userId: string },
) {
  if (input.body === defaultAiPromptBody(input.key)) {
    await restoreAiPrompt(db, input.key);
    return;
  }
  // Both timestamps come from the database clock, so an edit is always dated
  // after the row it changes.
  const createdAt = sql`now()`;
  const edit = { body: input.body, updatedByUserId: input.userId };
  await db
    .insert(aiPrompts)
    .values({
      key: input.key,
      ...edit,
      createdAt,
      updatedAt: sql`${createdAt} + interval '1 microsecond'`,
    })
    .onConflictDoUpdate({
      target: aiPrompts.key,
      set: {
        ...edit,
        updatedAt: sql`greatest(now(), ${aiPrompts.createdAt} + interval '1 microsecond')`,
      },
    });
}

/** Projects stored bodies into the explanation assembler. */
export function explainPromptBodies(
  bodies: Record<AiPromptKey, string>,
): ReviewDuckAgentPromptBodies {
  return {
    shared: bodies["explain.shared"],
    questionTask: bodies["explain.question_task"],
    unitTask: bodies["explain.unit_task"],
    submit: bodies["explain.submit"],
  };
}

/** Projects stored bodies into the deep-review assemblers. */
export function deepReviewPromptBodies(
  bodies: Record<AiPromptKey, string>,
): DeepReviewPromptBodies {
  return {
    changePrDeleted: bodies["deep_review.change.pr_deleted"],
    changePrAdded: bodies["deep_review.change.pr_added"],
    changePrRenamed: bodies["deep_review.change.pr_renamed"],
    changePrModified: bodies["deep_review.change.pr_modified"],
    changeRepoDeleted: bodies["deep_review.change.repo_deleted"],
    changeRepoCurrent: bodies["deep_review.change.repo_current"],
    scoutUser: bodies["deep_review.scout.user"],
    planUser: bodies["deep_review.plan.user"],
    relocateUser: bodies["deep_review.relocate.user"],
    refuteUser: bodies["deep_review.refute.user"],
    surveyUser: bodies["deep_review.survey.user"],
    dedupeUser: bodies["deep_review.dedupe.user"],
    checksUser: bodies["deep_review.checks.user"],
  };
}

/** Lists catalog metadata with the current and default bodies. */
export async function listAiPrompts(db: Database) {
  const bodies = await loadAiPromptBodies(db);
  return AI_PROMPT_KEYS.map((key) => {
    const definition = AI_PROMPT_CATALOG[key];
    const defaultBody = defaultAiPromptBody(key);
    return {
      ...definition,
      body: bodies[key],
      defaultBody,
      modified: bodies[key] !== defaultBody,
    };
  });
}
