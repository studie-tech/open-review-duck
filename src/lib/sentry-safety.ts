import type { NodeOptions } from "@sentry/nextjs";

const SENSITIVE_FIELD =
  /authorization|cookie|token|secret|source|prompt|output|signed.?url|file.?key|custom.?id|oauth.?code|request.?body|repository.?path/i;
const SENSITIVE_ROUTE =
  /(?:\/api\/(?:integrations|webhooks)\/|\/(?:github|gitlab|azure-devops)\/complete(?:[/?#]|$))/i;
const ROUTE_PAYLOAD_FIELD =
  /(?:^|[._-])(?:body|data|query|query_string|querystring)(?:$|[._-])/i;

/**
 * Limits what the SDK collects on its own to request metadata. User identity,
 * cookies, bodies, local variables, database parameters and AI prompts or
 * completions may carry repository content or credentials, so they stay off.
 */
export const sentryDataCollection: NonNullable<NodeOptions["dataCollection"]> =
  {
    userInfo: false,
    cookies: false,
    httpBodies: [],
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
  };

/** Returns the HTTPS ingest origin that browser telemetry may contact. */
export function sentryIngestOrigin(dsn: string | undefined) {
  if (!dsn) return undefined;
  try {
    const url = new URL(dsn);
    return url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** The part of an invitation link that lets someone join a workspace. */
const INVITATION_TOKEN = /(\/join\/)[^/?#\s]+/giu;

/** Removes query credentials from integration and webhook URLs. */
function sanitizedUrl(value: string) {
  if (!SENSITIVE_ROUTE.test(value)) return value;
  try {
    const url = new URL(value, "https://redaction.invalid");
    return url.origin === "https://redaction.invalid"
      ? url.pathname
      : `${url.origin}${url.pathname}`;
  } catch {
    return "[REDACTED]";
  }
}

/** Removes route-contextual request data after field-level redaction. */
function redactSensitiveRoutes(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) redactSensitiveRoutes(item);
    return;
  }
  const record = value as Record<string, unknown>;
  let sensitiveRouteContext = false;
  for (const [key, nested] of Object.entries(record)) {
    if (typeof nested !== "string") continue;
    if (SENSITIVE_ROUTE.test(nested)) {
      sensitiveRouteContext = true;
      record[key] = sanitizedUrl(nested);
    } else {
      record[key] = nested.replace(INVITATION_TOKEN, "$1[REDACTED]");
    }
  }
  for (const [key, nested] of Object.entries(record)) {
    if (sensitiveRouteContext && ROUTE_PAYLOAD_FIELD.test(key)) {
      record[key] = "[REDACTED]";
    } else {
      redactSensitiveRoutes(nested);
    }
  }
}

/** Removes repository and credential material before an event leaves the process. */
export function redactSentryEvent<T>(value: T): T {
  if (value == null) return value;

  const serialized = JSON.stringify(value, (key, nested) =>
    SENSITIVE_FIELD.test(key) ? "[REDACTED]" : nested,
  );
  if (serialized === undefined) return value;
  const redacted = JSON.parse(serialized) as T;
  redactSensitiveRoutes(redacted);
  return redacted;
}

/** Applies the production trace budget to high-value and ordinary operations. */
export function tracesSampler(context: { name?: string }) {
  const name = context.name ?? "";
  if (
    name.includes("/health") ||
    name.includes("/_next/") ||
    name.includes("/tree-sitter/")
  ) {
    return 0;
  }
  if (
    /sync|workflow|\/api\/ai\/|\/api\/webhooks\/|\/api\/integrations\/|\/(?:github|gitlab|azure-devops)\/complete|billing/i.test(
      name,
    )
  ) {
    return 0.1;
  }
  return 0.01;
}
