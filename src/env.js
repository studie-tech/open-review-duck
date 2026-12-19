import { createEnv } from "@t3-oss/env-nextjs";
import { z } from "zod";
import { applicationSecretSchema } from "./lib/environment-secret.js";

const environmentSecretSchema =
  process.env.NODE_ENV === "production"
    ? applicationSecretSchema
    : z.string().min(32);

export const env = createEnv({
  /** Server-only configuration validated before application initialization. */
  server: {
    DEPLOYMENT_MODE: z.enum(["local", "saas"]).default("saas"),
    DATABASE_URL: z.string().url(),
    MIGRATION_DATABASE_URL: z.string().url().optional(),
    // Raises the floor the runtime derives from DEEP_REVIEW_TOOL_SLOTS, for
    // deployments that drain whole review lanes inside one process. The
    // ceiling guards a shared Postgres max_connections, because every
    // concurrent serverless instance carries its own pool.
    DATABASE_POOL_MAX: z.coerce.number().int().min(2).max(50).default(5),
    CLERK_SECRET_KEY: z.string().min(1).optional(),
    ENCRYPTION_KEY: environmentSecretSchema.optional(),
    CLERK_WEBHOOK_SIGNING_SECRET: z.string().min(1).optional(),
    CRON_SECRET: environmentSecretSchema.optional(),
    APP_URL: z.string().url().optional(),
    LOCAL_DATA_DIR: z.string().min(1).default("/data"),
    LOCAL_SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    STORAGE_ID_KEY: environmentSecretSchema.optional(),
    UPLOADTHING_TOKEN: z.string().min(1).optional(),
    OPENROUTER_MANAGEMENT_KEY: z.string().min(1).optional(),
    OPENROUTER_MODEL_ALLOWLIST: z
      .string()
      .trim()
      .min(1)
      .refine((value) => !value.includes(","), {
        error: "OPENROUTER_MODEL_ALLOWLIST must contain one model slug",
      })
      .optional(),
    GITHUB_APP_ID: z
      .string()
      .regex(/^[1-9]\d{0,19}$/)
      .optional(),
    GITHUB_APP_SLUG: z
      .string()
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/)
      .optional(),
    GITHUB_APP_CLIENT_ID: z.string().min(1).optional(),
    GITHUB_APP_CLIENT_SECRET: environmentSecretSchema.optional(),
    GITHUB_APP_PRIVATE_KEY: z.string().min(1).optional(),
    GITHUB_WEBHOOK_SECRET: environmentSecretSchema.optional(),
    GITLAB_CLIENT_ID: z.string().min(1).optional(),
    GITLAB_CLIENT_SECRET: environmentSecretSchema.optional(),
    OAUTH_STATE_SECRET: environmentSecretSchema.optional(),
    SENTRY_DSN: z.string().url().optional(),
    SENTRY_ENVIRONMENT: z.string().min(1).optional(),
    SOURCE_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
    SOURCE_RETENTION_SNAPSHOTS: z.coerce.number().int().min(1).default(5),
    // An automatic synchronization (a provider webhook or a background check)
    // waits until its pull request or branch has not moved for this long, so
    // a burst of pushes is analyzed once, at its newest head. A reviewer who
    // opens or refreshes the pull request never waits. Zero analyzes at once.
    SYNC_QUIET_PERIOD_SECONDS: z.coerce
      .number()
      .int()
      .min(0)
      .max(3_600)
      .default(180),
    // The longest an automatic synchronization waits in total, so a branch
    // that never settles is still analyzed this often.
    SYNC_MAX_DEFERRAL_SECONDS: z.coerce
      .number()
      .int()
      .min(0)
      .max(86_400)
      .default(900),
    MANAGED_AI_DAILY_REQUEST_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .default(40),
    MANAGED_AI_USER_DAILY_REQUEST_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .default(10),
    MANAGED_AI_PAID_USER_DAILY_REQUEST_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .default(100),
    MANAGED_AI_GROWTH_USER_DAILY_REQUEST_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .default(200),
    MANAGED_AI_SCALE_USER_DAILY_REQUEST_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .default(300),
    MANAGED_AI_ULTRA_USER_DAILY_REQUEST_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .default(1000),
    MANAGED_AI_FREE_MONTHLY_TOKEN_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .default(5_000_000),
    // Whether free accounts may run full pull-request reviews and publish
    // their findings automatically, within the free monthly allowance.
    MANAGED_AI_FREE_DEEP_REVIEW: z
      .enum(["true", "false"])
      .default("true")
      .transform((value) => value === "true"),
    MANAGED_AI_PAID_MONTHLY_TOKEN_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .default(20_000_000),
    MANAGED_AI_GROWTH_MONTHLY_TOKEN_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .default(60_000_000),
    MANAGED_AI_SCALE_MONTHLY_TOKEN_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .default(200_000_000),
    MANAGED_AI_ULTRA_MONTHLY_TOKEN_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .default(1_000_000_000),
    AI_MAX_MODEL_STEPS: z.coerce.number().int().min(9).max(64).default(64),
    AI_MAX_TOOL_CALLS: z.coerce.number().int().min(32).max(256).default(256),
    AI_MAX_DISTINCT_FILES: z.coerce
      .number()
      .int()
      .min(16)
      .max(200)
      .default(200),
    AI_MAX_SOURCE_BYTES: z.coerce
      .number()
      .int()
      .min(1_048_576)
      .max(8_388_608)
      .default(8_388_608),
    AI_MAX_DURATION_MS: z.coerce
      .number()
      .int()
      .min(60_000)
      .max(1_800_000)
      .default(1_800_000),
    // Instantaneous concurrency, never a coverage cap: every selected file is
    // reviewed, and this only bounds how many are in flight at one instant.
    // Each lane holds one model request at a time and every turn is its own
    // durable step, so lanes are bounded by the provider's rate limit and by
    // database connections rather than by function time or memory, and
    // rate-limited turns back off as the provider asks. Throughput is the
    // reason to raise it: with ~45 s per file and the AI_MAX_DURATION_MS run
    // limit, four lanes review roughly 160 files of a repository audit before
    // the run stops, sixteen roughly 640.
    //
    // Raising it needs a connection budget first; the pool does not grow with
    // it. A lane's tool bodies write on the pooled handle, so one process
    // draining every lane can want lanes × DEEP_REVIEW_TOOL_SLOTS connections
    // (64 at sixteen lanes), while the pool stays at max(DATABASE_POOL_MAX,
    // DEEP_REVIEW_TOOL_SLOTS + 4) and callers wait their turn. Every
    // concurrent serverless instance carries its own pool against one shared
    // Postgres max_connections, so instances × pool must stay below it with
    // room for migrations and admin sessions; a direct connection to a small
    // server reaches that limit after a few instances. Before raising this,
    // raise DATABASE_POOL_MAX only as far as that budget allows, or point
    // DATABASE_URL at the database's PgBouncer port, which multiplexes many
    // client connections onto few server ones.
    DEEP_REVIEW_EXECUTION_SLOTS: z.coerce
      .number()
      .int()
      .min(1)
      .max(32)
      .default(4),
    // Sized per file rather than per run: the ceiling bounds how much of a
    // repository one review exposes, and that scales with the files reviewed.
    DEEP_REVIEW_TOOL_CALLS_PER_FILE: z.coerce
      .number()
      .int()
      .min(4)
      .max(200)
      .default(25),
    // Concurrent tool bodies inside one file scout, and the term the runtime
    // derives the DATABASE_POOL_MAX floor from.
    DEEP_REVIEW_TOOL_SLOTS: z.coerce.number().int().min(1).max(16).default(4),
    // Durable model turns one file scout may take; each turn is its own step,
    // so a crash resumes at a turn boundary instead of restarting the file.
    DEEP_REVIEW_FILE_MAX_TURNS: z.coerce
      .number()
      .int()
      .min(1)
      .max(10)
      .default(3),
    // Changed lines in a file before it earns a pre-scan planning call. A plan
    // over a three-line change has nothing to rank and only adds noise.
    DEEP_REVIEW_PLAN_LINE_THRESHOLD: z.coerce
      .number()
      .int()
      .min(1)
      .max(10_000)
      .default(50),
    // Surviving findings required before one clustering call is worth making;
    // below it the deterministic collapse has already done the work.
    DEEP_REVIEW_DEDUPE_MIN: z.coerce.number().int().min(2).max(100).default(3),
    ALLOW_PRIVATE_PROVIDER_HOSTS: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    ALLOW_PRIVATE_AI_HOSTS: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
  },

  /** Public build-time configuration safe to expose to browser bundles. */
  client: {
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: z.string().min(1).optional(),
    NEXT_PUBLIC_DEPLOYMENT_MODE: z.enum(["local", "saas"]).optional(),
    NEXT_PUBLIC_SENTRY_DSN: z.string().url().optional(),
    NEXT_PUBLIC_SENTRY_ENVIRONMENT: z.string().min(1).optional(),
  },

  /** Explicit environment mapping compatible with Node, Edge, and browser builds. */
  runtimeEnv: {
    DEPLOYMENT_MODE: process.env.DEPLOYMENT_MODE,
    DATABASE_URL: process.env.DATABASE_URL,
    MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL,
    DATABASE_POOL_MAX: process.env.DATABASE_POOL_MAX,
    CLERK_SECRET_KEY: process.env.CLERK_SECRET_KEY,
    ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
    CLERK_WEBHOOK_SIGNING_SECRET: process.env.CLERK_WEBHOOK_SIGNING_SECRET,
    CRON_SECRET: process.env.CRON_SECRET,
    APP_URL: process.env.APP_URL,
    LOCAL_DATA_DIR: process.env.LOCAL_DATA_DIR,
    LOCAL_SESSION_TTL_DAYS: process.env.LOCAL_SESSION_TTL_DAYS,
    STORAGE_ID_KEY: process.env.STORAGE_ID_KEY,
    UPLOADTHING_TOKEN: process.env.UPLOADTHING_TOKEN,
    OPENROUTER_MANAGEMENT_KEY: process.env.OPENROUTER_MANAGEMENT_KEY,
    OPENROUTER_MODEL_ALLOWLIST: process.env.OPENROUTER_MODEL_ALLOWLIST,
    GITHUB_APP_ID: process.env.GITHUB_APP_ID,
    GITHUB_APP_SLUG: process.env.GITHUB_APP_SLUG,
    GITHUB_APP_CLIENT_ID: process.env.GITHUB_APP_CLIENT_ID,
    GITHUB_APP_CLIENT_SECRET: process.env.GITHUB_APP_CLIENT_SECRET,
    GITHUB_APP_PRIVATE_KEY: process.env.GITHUB_APP_PRIVATE_KEY,
    GITHUB_WEBHOOK_SECRET: process.env.GITHUB_WEBHOOK_SECRET,
    GITLAB_CLIENT_ID: process.env.GITLAB_CLIENT_ID,
    GITLAB_CLIENT_SECRET: process.env.GITLAB_CLIENT_SECRET,
    OAUTH_STATE_SECRET: process.env.OAUTH_STATE_SECRET,
    SENTRY_DSN: process.env.SENTRY_DSN,
    SENTRY_ENVIRONMENT: process.env.SENTRY_ENVIRONMENT,
    SOURCE_RETENTION_DAYS: process.env.SOURCE_RETENTION_DAYS,
    SOURCE_RETENTION_SNAPSHOTS: process.env.SOURCE_RETENTION_SNAPSHOTS,
    SYNC_QUIET_PERIOD_SECONDS: process.env.SYNC_QUIET_PERIOD_SECONDS,
    SYNC_MAX_DEFERRAL_SECONDS: process.env.SYNC_MAX_DEFERRAL_SECONDS,
    MANAGED_AI_DAILY_REQUEST_LIMIT: process.env.MANAGED_AI_DAILY_REQUEST_LIMIT,
    MANAGED_AI_USER_DAILY_REQUEST_LIMIT:
      process.env.MANAGED_AI_USER_DAILY_REQUEST_LIMIT,
    MANAGED_AI_PAID_USER_DAILY_REQUEST_LIMIT:
      process.env.MANAGED_AI_PAID_USER_DAILY_REQUEST_LIMIT,
    MANAGED_AI_GROWTH_USER_DAILY_REQUEST_LIMIT:
      process.env.MANAGED_AI_GROWTH_USER_DAILY_REQUEST_LIMIT,
    MANAGED_AI_SCALE_USER_DAILY_REQUEST_LIMIT:
      process.env.MANAGED_AI_SCALE_USER_DAILY_REQUEST_LIMIT,
    MANAGED_AI_ULTRA_USER_DAILY_REQUEST_LIMIT:
      process.env.MANAGED_AI_ULTRA_USER_DAILY_REQUEST_LIMIT,
    MANAGED_AI_FREE_MONTHLY_TOKEN_LIMIT:
      process.env.MANAGED_AI_FREE_MONTHLY_TOKEN_LIMIT,
    MANAGED_AI_FREE_DEEP_REVIEW: process.env.MANAGED_AI_FREE_DEEP_REVIEW,
    MANAGED_AI_PAID_MONTHLY_TOKEN_LIMIT:
      process.env.MANAGED_AI_PAID_MONTHLY_TOKEN_LIMIT,
    MANAGED_AI_GROWTH_MONTHLY_TOKEN_LIMIT:
      process.env.MANAGED_AI_GROWTH_MONTHLY_TOKEN_LIMIT,
    MANAGED_AI_SCALE_MONTHLY_TOKEN_LIMIT:
      process.env.MANAGED_AI_SCALE_MONTHLY_TOKEN_LIMIT,
    MANAGED_AI_ULTRA_MONTHLY_TOKEN_LIMIT:
      process.env.MANAGED_AI_ULTRA_MONTHLY_TOKEN_LIMIT,
    AI_MAX_MODEL_STEPS: process.env.AI_MAX_MODEL_STEPS,
    AI_MAX_TOOL_CALLS: process.env.AI_MAX_TOOL_CALLS,
    AI_MAX_DISTINCT_FILES: process.env.AI_MAX_DISTINCT_FILES,
    AI_MAX_SOURCE_BYTES: process.env.AI_MAX_SOURCE_BYTES,
    AI_MAX_DURATION_MS: process.env.AI_MAX_DURATION_MS,
    DEEP_REVIEW_EXECUTION_SLOTS: process.env.DEEP_REVIEW_EXECUTION_SLOTS,
    DEEP_REVIEW_TOOL_CALLS_PER_FILE:
      process.env.DEEP_REVIEW_TOOL_CALLS_PER_FILE,
    DEEP_REVIEW_TOOL_SLOTS: process.env.DEEP_REVIEW_TOOL_SLOTS,
    DEEP_REVIEW_FILE_MAX_TURNS: process.env.DEEP_REVIEW_FILE_MAX_TURNS,
    DEEP_REVIEW_PLAN_LINE_THRESHOLD:
      process.env.DEEP_REVIEW_PLAN_LINE_THRESHOLD,
    DEEP_REVIEW_DEDUPE_MIN: process.env.DEEP_REVIEW_DEDUPE_MIN,
    ALLOW_PRIVATE_PROVIDER_HOSTS: process.env.ALLOW_PRIVATE_PROVIDER_HOSTS,
    ALLOW_PRIVATE_AI_HOSTS: process.env.ALLOW_PRIVATE_AI_HOSTS,
    NODE_ENV: process.env.NODE_ENV,
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY:
      process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
    NEXT_PUBLIC_DEPLOYMENT_MODE: process.env.NEXT_PUBLIC_DEPLOYMENT_MODE,
    NEXT_PUBLIC_SENTRY_DSN: process.env.NEXT_PUBLIC_SENTRY_DSN,
    NEXT_PUBLIC_SENTRY_ENVIRONMENT: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT,
  },
  /** Compilation-only CI may bypass runtime secret validation. */
  skipValidation: !!process.env.SKIP_ENV_VALIDATION,
  /** Optional variables treat empty deployment fields as absent. */
  emptyStringAsUndefined: true,
});
