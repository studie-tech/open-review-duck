import { z } from "zod";
import {
  type EvalCase,
  evalCaseText,
  evalLabels,
  evalSplits,
  longTextMessage,
  missingTextMessage,
} from "~/lib/evaluation-rules";

export * from "~/lib/evaluation-rules";

/** Builds the schema of one text field from its shared rule. */
function text(rule: (typeof evalCaseText)[keyof typeof evalCaseText]) {
  let schema = z.string();
  if (rule.trim) schema = schema.trim();
  if (rule.required) schema = schema.min(1, missingTextMessage(rule.name));
  return schema.max(rule.max, longTextMessage(rule.name, rule.max));
}

export const evalCaseSchema = z.object({
  title: text(evalCaseText.title),
  path: text(evalCaseText.path),
  source: text(evalCaseText.source),
  previousSource: text(evalCaseText.previousSource).default(""),
  finding: text(evalCaseText.finding),
  existingCode: text(evalCaseText.existingCode).default(""),
  label: z.enum(evalLabels, "Choose a ground-truth label."),
  rationale: text(evalCaseText.rationale).default(""),
  split: z.enum(evalSplits, "Choose a dataset split.").default("development"),
  sourceFindingId: z.string().max(64).optional(),
});

/** True when two types accept exactly the same values. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
// The browser validates with the shared rules, so the schema must produce
// exactly the shared case type.
true satisfies Same<z.output<typeof evalCaseSchema>, EvalCase>;
