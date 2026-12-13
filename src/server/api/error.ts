import type { TRPCError } from "@trpc/server";
import { ZodError } from "zod";
import { deepestCause } from "~/lib/error-cause";
import { trpcCodeMessage } from "~/lib/user-facing-error";
import { describeValidationIssues } from "~/lib/validation-messages";

const INTERNAL_ERROR_MESSAGE =
  "ReviewDuck could not complete this request. Please try again.";

interface InternalErrorDetails {
  name: string;
  code?: string;
  constraint?: string;
  table?: string;
  column?: string;
}

/**
 * Builds the message a tRPC client receives: unexpected failures are hidden,
 * input-validation failures read as sentences instead of serialized issues,
 * and errors thrown without a message get copy for their code.
 */
export function publicTrpcErrorMessage(
  error: Pick<TRPCError, "code" | "message" | "cause">,
) {
  if (error.code === "INTERNAL_SERVER_ERROR") return INTERNAL_ERROR_MESSAGE;
  if (error.cause instanceof ZodError) {
    return describeValidationIssues(error.cause.issues);
  }
  if (error.message === error.code) {
    return trpcCodeMessage(error.code) ?? error.message;
  }
  return error.message;
}

/** Extracts non-secret structural diagnostics from the deepest server failure. */
export function internalErrorDetails(cause: unknown): InternalErrorDetails {
  const current = deepestCause(cause);
  const record =
    typeof current === "object" && current !== null
      ? (current as Record<string, unknown>)
      : undefined;
  /** Returns one bounded diagnostic string without coercing arbitrary values. */
  const diagnosticString = (value: unknown) =>
    typeof value === "string" && value.length > 0
      ? value.slice(0, 160)
      : undefined;
  return {
    name:
      current instanceof Error
        ? current.name
        : (diagnosticString(record?.name) ?? "UnknownError"),
    code: diagnosticString(record?.code),
    constraint: diagnosticString(record?.constraint),
    table: diagnosticString(record?.table),
    column: diagnosticString(record?.column),
  };
}
