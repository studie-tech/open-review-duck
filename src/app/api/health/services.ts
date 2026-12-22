import { z } from "zod";
import { env } from "~/env";
import { workflowUsesApplicationDatabase } from "~/lib/deployment";
import { bounded } from "./bounded";

const credits = z.object({
  data: z.object({
    total_credits: z.number(),
    total_usage: z.number(),
    grant_credits: z.number().optional(),
    grant_usage: z.number().optional(),
  }),
});
const instance = z.object({ id: z.string().min(1) });
const modelEndpoints = z.object({
  data: z.object({
    id: z.string(),
    endpoints: z.array(
      z.object({
        status: z.number(),
        supported_parameters: z.array(z.string()),
      }),
    ),
  }),
});

/** Reads provider metadata without sending prompts or following redirects with credentials. */
async function metadata(url: string, key?: string) {
  const response = await fetch(url, {
    headers: key ? { authorization: `Bearer ${key}` } : undefined,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  return response.json();
}

/** Verifies that the managed account can still fund requests. */
async function openRouterReady() {
  if (!env.OPENROUTER_MANAGEMENT_KEY) return false;
  const body = await metadata(
    "https://openrouter.ai/api/v1/credits",
    env.OPENROUTER_MANAGEMENT_KEY,
  );
  const { data } = credits.parse(body);
  return (
    data.total_credits > data.total_usage ||
    (data.grant_credits ?? 0) > (data.grant_usage ?? 0)
  );
}

/** Requires a live endpoint that supports the tools used by managed reviews. */
async function modelReady() {
  const model = env.OPENROUTER_MODEL_ALLOWLIST;
  if (!model) return false;
  const slug = model.split("/").map(encodeURIComponent).join("/");
  const body = await metadata(
    `https://openrouter.ai/api/v1/models/${slug}/endpoints`,
  );
  const { data } = modelEndpoints.parse(body);
  return (
    data.id === model &&
    data.endpoints.some(
      (endpoint) =>
        endpoint.status === 0 &&
        endpoint.supported_parameters.includes("tools"),
    )
  );
}

/** Reads instance metadata without listing users. */
async function clerkReady() {
  if (!env.CLERK_SECRET_KEY) return false;
  const body = await metadata(
    "https://api.clerk.com/v1/instance",
    env.CLERK_SECRET_KEY,
  );
  return instance.safeParse(body).success;
}

/** Authenticates to source storage without listing or uploading files. */
async function storageReady() {
  if (!env.UPLOADTHING_TOKEN) return false;
  const { UTApi } = await import("uploadthing/server");
  const api = new UTApi({ token: env.UPLOADTHING_TOKEN, logLevel: "Error" });
  await api.getUsageInfo();
  return true;
}

/** Exercise the managed workflow store without dispatching work or loading run payloads. */
async function workflowReady() {
  const { getWorld } = await import("workflow/runtime");
  const world = await getWorld();
  await world.runs.list({
    workflowName: "reviewduck-health",
    pagination: { limit: 1 },
    resolveData: "none",
  });
  return true;
}

/** Checks hosted dependencies independently so a single outage names the failed service. */
async function probeServices() {
  const [clerk, openrouter, model, storage, workflow] = await Promise.all([
    bounded(clerkReady(), false),
    bounded(openRouterReady(), false),
    bounded(modelReady(), false),
    bounded(storageReady(), false),
    workflowUsesApplicationDatabase(process.env.WORKFLOW_TARGET_WORLD)
      ? undefined
      : bounded(workflowReady(), false),
  ]);
  const checks = { clerk, openrouter, model, storage };
  return workflow === undefined ? checks : { ...checks, workflow };
}

let cached:
  | { expires: number; result: ReturnType<typeof probeServices> }
  | undefined;

/** Coalesces bursts on the public endpoint without caching between monitor polls. */
export function serviceChecks() {
  const now = Date.now();
  if (!cached || now >= cached.expires) {
    cached = { expires: now + 30_000, result: probeServices() };
  }
  return cached.result;
}
