import type { EvalMode } from "~/lib/evaluation-rules";

export interface DiscoveryFinding {
  title: string;
  body: string;
  severity: string;
  category: string;
  existingCode: string;
}

export interface VerificationVote {
  verdict: "refuted" | "not_refuted" | "unverified";
  refutation: string;
  evidencePath: string;
  evidenceLine: number | null;
}

export type ParsedEvalOutput =
  | {
      kind: "discovery";
      completed: boolean;
      findings: DiscoveryFinding[];
      summary: string;
    }
  | { kind: "verification"; votes: VerificationVote[] };

/** Reads a string property, treating every other value as absent. */
function text(record: Record<string, unknown>, key: string) {
  const value = record[key];
  return typeof value === "string" ? value.trim() : "";
}

/** Returns the plain object behind a JSON value, or null for anything else. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Parses JSON that a model may have wrapped in a Markdown code fence. */
function parseJson(output: string): unknown {
  let body = output.trim();
  if (body.startsWith("```")) {
    const newline = body.indexOf("\n");
    const close = body.lastIndexOf("```");
    if (newline < 0 || close <= newline) return null;
    body = body.slice(newline + 1, close).trim();
  }
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** The case a verification output was recorded for, as the runner asked it. */
export interface VerifiedCase {
  id: string;
  path: string;
}

/**
 * Reads the vote production counted for one verification case.
 *
 * Applies the production refutation policy: votes without a string id or for
 * another finding are ignored, a repeated id voids the whole batch, and a
 * refutation without reasoning or with evidence outside the case's file is
 * unverified rather than a discard.
 */
function countedVotes(
  votes: unknown[],
  example: VerifiedCase,
): VerificationVote[] {
  const identified = votes.flatMap((entry) => {
    const vote = asRecord(entry);
    return vote && typeof vote.id === "string" ? [{ id: vote.id, vote }] : [];
  });
  const ids = new Set(identified.map((entry) => entry.id));
  if (ids.size !== identified.length) return [];
  return identified
    .filter((entry) => entry.id === example.id)
    .map(({ vote }) => {
      const refutation = text(vote, "refutation");
      const evidencePath = text(vote, "evidencePath");
      // Only the literal "refuted" discards, and only with supporting evidence.
      const verdict =
        vote.verdict !== "refuted"
          ? "not_refuted"
          : refutation && evidencePath && vote.evidencePath === example.path
            ? "refuted"
            : "unverified";
      return {
        verdict,
        refutation,
        evidencePath,
        evidenceLine:
          typeof vote.evidenceLine === "number" ? vote.evidenceLine : null,
      };
    });
}

/**
 * Turns a recorded model output into fields a person can grade at a glance.
 *
 * Returns null when the output does not have the shape the runner records, so
 * the caller can fall back to showing the raw text. Verification output keeps
 * only the vote production counted for `example`.
 */
export function parseEvalOutput(
  mode: EvalMode,
  output: string,
  example: VerifiedCase,
): ParsedEvalOutput | null {
  const parsed = asRecord(parseJson(output));
  if (!parsed) return null;
  if (mode === "discovery") {
    if (!Array.isArray(parsed.findings)) return null;
    return {
      kind: "discovery",
      completed: parsed.completed === true,
      summary: text(parsed, "summary"),
      findings: parsed.findings.flatMap((entry) => {
        const finding = asRecord(entry);
        if (!finding) return [];
        return [
          {
            title: text(finding, "title"),
            body: text(finding, "body"),
            severity: text(finding, "severity").toLowerCase(),
            category: text(finding, "category").toLowerCase(),
            existingCode: text(finding, "existing_code"),
          },
        ];
      }),
    };
  }
  if (!Array.isArray(parsed.votes)) return null;
  return { kind: "verification", votes: countedVotes(parsed.votes, example) };
}
