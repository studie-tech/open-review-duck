import { z } from "zod";

/** A validation issue as produced by Zod, or parsed back from its JSON form. */
export interface ValidationIssue {
  readonly code?: string;
  readonly path?: readonly PropertyKey[];
  readonly message?: string;
}

/** A validation issue with its code-specific details, such as `minimum`. */
type IssueDetails = ValidationIssue & Readonly<Record<string, unknown>>;

const FIELD_WORDS: Record<string, string> = {
  ai: "AI",
  api: "API",
  ci: "CI",
  id: "ID",
  ids: "IDs",
  json: "JSON",
  pr: "PR",
  ssh: "SSH",
  url: "URL",
  urls: "URLs",
  uuid: "ID",
};

const FORMAT_REQUIREMENTS: Record<string, string> = {
  base64: "must be Base64-encoded",
  base64url: "must be Base64URL-encoded",
  cidrv4: "must be an IPv4 range",
  cidrv6: "must be an IPv6 range",
  date: "must be a date such as 2026-01-31",
  datetime: "must be a date and time",
  duration: "must be a duration",
  email: "must be an email address",
  emoji: "must be an emoji",
  ipv4: "must be an IPv4 address",
  ipv6: "must be an IPv6 address",
  json_string: "must be valid JSON",
  time: "must be a time such as 14:30",
  url: "must be a full URL, such as https://example.com",
};

const numberFormat = new Intl.NumberFormat("en-US");

/** Formats a numeric bound with thousands separators. */
function formatBound(value: unknown) {
  return typeof value === "number" || typeof value === "bigint"
    ? numberFormat.format(value)
    : String(value);
}

/** Pluralizes a unit noun for a numeric bound. */
function countOf(value: unknown, singular: string, plural = `${singular}s`) {
  return `${formatBound(value)} ${Number(value) === 1 ? singular : plural}`;
}

/** Turns a schema key such as `baseUrl` or `provider_id` into a readable label. */
export function fieldLabel(key: string) {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word) => FIELD_WORDS[word.toLowerCase()] ?? word.toLowerCase());
  if (words.length === 0) return "This value";
  const [first = "", ...rest] = words;
  return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(" ");
}

/** Returns the label of the closest named field on an issue path. */
function issueLabel(path: readonly PropertyKey[] | undefined) {
  const key = [...(path ?? [])]
    .reverse()
    .find((segment): segment is string => typeof segment === "string");
  return key === undefined ? "This value" : fieldLabel(key);
}

/** Reports whether Zod would generate this message itself for the issue. */
function hasGeneratedMessage(issue: ValidationIssue) {
  if (!issue.message || issue.message === "Invalid input") return true;
  if (issue.code === "custom") return false;
  // Zod strips the rejected input from finished issues, so its invalid-type
  // wording cannot be regenerated and is recognized by its fixed prefix.
  if (issue.code === "invalid_type") {
    return issue.message.startsWith("Invalid input");
  }
  const generated = z.config().localeError?.(issue as z.core.$ZodRawIssue);
  const text = typeof generated === "string" ? generated : generated?.message;
  return text === issue.message;
}

/** Describes a minimum-size violation for the given value kind. */
function tooSmall(label: string, issue: IssueDetails) {
  const { minimum, inclusive = true, exact } = issue;
  switch (issue.origin) {
    case "string":
      if (Number(minimum) <= 1 && inclusive) return `${label} is required.`;
      return exact
        ? `${label} must be exactly ${countOf(minimum, "character")}.`
        : `${label} must be at least ${countOf(minimum, "character")}.`;
    case "array":
    case "set":
      if (Number(minimum) <= 1 && inclusive) {
        return `${label} needs at least one item.`;
      }
      return `${label} needs at least ${countOf(minimum, "item")}.`;
    case "number":
    case "int":
    case "bigint":
      return inclusive
        ? `${label} must be at least ${formatBound(minimum)}.`
        : `${label} must be greater than ${formatBound(minimum)}.`;
    case "date":
      return `${label} is too early.`;
    default:
      return `${label} is too small.`;
  }
}

/** Describes a maximum-size violation for the given value kind. */
function tooBig(label: string, issue: IssueDetails) {
  const { maximum, inclusive = true, exact } = issue;
  switch (issue.origin) {
    case "string":
      return exact
        ? `${label} must be exactly ${countOf(maximum, "character")}.`
        : `${label} must be at most ${countOf(maximum, "character")}.`;
    case "array":
    case "set":
      return `${label} can have at most ${countOf(maximum, "item")}.`;
    case "number":
    case "int":
    case "bigint":
      return inclusive
        ? `${label} must be at most ${formatBound(maximum)}.`
        : `${label} must be less than ${formatBound(maximum)}.`;
    case "date":
      return `${label} is too late.`;
    case "file":
      return `${label} is too large.`;
    default:
      return `${label} is too large.`;
  }
}

/** Describes a string-format violation such as a malformed URL. */
function invalidFormat(label: string, issue: IssueDetails) {
  switch (issue.format) {
    case "starts_with":
      return `${label} must start with “${String(issue.prefix)}”.`;
    case "ends_with":
      return `${label} must end with “${String(issue.suffix)}”.`;
    case "includes":
      return `${label} must include “${String(issue.includes)}”.`;
    case "regex":
      return `${label} contains characters that are not allowed.`;
    case "guid":
    case "uuid":
      return `${label} is malformed.`;
    default: {
      const requirement =
        typeof issue.format === "string"
          ? FORMAT_REQUIREMENTS[issue.format]
          : undefined;
      return requirement
        ? `${label} ${requirement}.`
        : `${label} is not in the expected format.`;
    }
  }
}

/** Describes one value that is not among the allowed options. */
function invalidValue(label: string, issue: IssueDetails) {
  const values = Array.isArray(issue.values) ? issue.values : [];
  if (values.length > 0 && values.length <= 5) {
    return `${label} must be one of: ${values.map(String).join(", ")}.`;
  }
  return `${label} has an unsupported value.`;
}

/** Renders one validation issue as a sentence a person can act on. */
export function describeValidationIssue(validationIssue: ValidationIssue) {
  const issue = validationIssue as IssueDetails;
  if (!hasGeneratedMessage(issue)) {
    return /[.!?]$/.test(issue.message ?? "")
      ? (issue.message as string)
      : `${issue.message}.`;
  }
  const label = issueLabel(issue.path);
  switch (issue.code) {
    case "too_small":
      return tooSmall(label, issue);
    case "too_big":
      return tooBig(label, issue);
    case "invalid_format":
      return invalidFormat(label, issue);
    case "invalid_value":
      return invalidValue(label, issue);
    case "invalid_type":
      return issue.message?.endsWith("received undefined")
        ? `${label} is required.`
        : `${label} has the wrong type.`;
    case "invalid_key": {
      const path = issue.path ?? [];
      const key = path.at(-1);
      const parent = issueLabel(path.slice(0, -1));
      const [keyIssue] = Array.isArray(issue.issues)
        ? (issue.issues as ValidationIssue[])
        : [];
      if (keyIssue && !hasGeneratedMessage(keyIssue)) {
        const reason = keyIssue.message?.replace(/[.!?]$/, "");
        return typeof key === "string" ? `${reason}: “${key}”.` : `${reason}.`;
      }
      return typeof key === "string"
        ? `${parent} contains a name that is not allowed: “${key}”.`
        : `${parent} contains a name that is not allowed.`;
    }
    case "invalid_element":
      return `${label} contains an invalid entry.`;
    case "not_multiple_of":
      return `${label} must be a multiple of ${formatBound(issue.divisor)}.`;
    case "unrecognized_keys": {
      const keys = Array.isArray(issue.keys) ? issue.keys.map(String) : [];
      return keys.length > 0
        ? `Unexpected ${keys.length === 1 ? "field" : "fields"}: ${keys.join(", ")}.`
        : "The request contains unexpected fields.";
    }
    default:
      return `${label} is not valid.`;
  }
}

/** Summarizes validation issues as one readable message, leading with the first. */
export function describeValidationIssues(
  issues: readonly ValidationIssue[],
): string {
  const [first] = issues;
  if (!first) return "Some values are not valid. Check them and try again.";
  const message = describeValidationIssue(first);
  const others = new Set(
    issues.slice(1).map((issue) => issueLabel(issue.path)),
  );
  others.delete(issueLabel(first.path));
  if (others.size === 0) return message;
  return `${message} ${countOf(others.size, "other field")} also ${others.size === 1 ? "needs" : "need"} attention.`;
}

/** Recovers Zod issues from an error message that carries their JSON form. */
export function parseSerializedValidationIssues(
  message: string,
): ValidationIssue[] | null {
  const trimmed = message.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every(
        (issue) =>
          typeof issue === "object" &&
          issue !== null &&
          typeof issue.code === "string" &&
          Array.isArray(issue.path) &&
          typeof issue.message === "string",
      )
    ) {
      return parsed as ValidationIssue[];
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Returns what a schema rejects about one form value, or null when it passes.
 * `field` names the value in generated messages, such as `providerId`.
 */
export function validationProblem(
  schema: z.ZodType,
  value: unknown,
  field?: string,
) {
  const result = schema.safeParse(value);
  if (result.success) return null;
  const issues = field
    ? result.error.issues.map((issue) => ({
        ...issue,
        path: [field, ...issue.path],
      }))
    : result.error.issues;
  return describeValidationIssues(issues);
}
