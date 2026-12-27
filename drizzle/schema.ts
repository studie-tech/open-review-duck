import { relations, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTableCreator,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type { ReportedMergeCheck } from "../src/lib/merge-check";
import type { PullRequestLabel } from "../src/lib/pull-request-labels";

export const createTable = pgTableCreator((name) => `open_review_duck_${name}`);

/** Raw bytes; node-postgres reads `bytea` as a Buffer and writes one as-is. */
const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (value) =>
    Buffer.from(value.buffer, value.byteOffset, value.byteLength),
});

export const providerEnum = pgEnum("provider", [
  "github",
  "gitlab",
  "azure_devops",
  "bitbucket",
]);
export const sourceBlobStateEnum = pgEnum("source_blob_state", [
  "uploading",
  "ready",
  "failed",
  "deleting",
]);
export const sourceStorageEnum = pgEnum("source_storage", [
  "uploadthing",
  "local",
]);
export const workflowRunStatusEnum = pgEnum("workflow_run_status", [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export const semanticArtifactStatusEnum = pgEnum("semantic_artifact_status", [
  "uploading",
  "validating",
  "ready",
  "rejected",
  "deleting",
]);
export const pullRequestStateEnum = pgEnum("pull_request_state", [
  "open",
  "merged",
  "closed",
  "draft",
]);
export const repositoryIntakeModeEnum = pgEnum("repository_intake_mode", [
  "manual",
  "assigned",
  "all",
]);
export const reviewQueueStateEnum = pgEnum("review_queue_state", [
  "active",
  "removed",
]);
export const reviewQueueSourceEnum = pgEnum("review_queue_source", [
  "manual",
  "assigned",
  "all",
]);
export const symbolKindEnum = pgEnum("symbol_kind", [
  "constant",
  "variable",
  "function",
  "method",
  "class",
  "module",
  "test",
  "test_suite",
  "test_hook",
  "binary",
  "file",
]);
export const sourceChangeTypeEnum = pgEnum("source_change_type", [
  "added",
  "modified",
  "deleted",
  "renamed",
]);
export const aiModeEnum = pgEnum("ai_mode", ["off", "on_demand", "automatic"]);
export const aiJobKindEnum = pgEnum("ai_job_kind", [
  "explain",
  "review",
  "review_file",
  "review_survey",
  "semantic_cluster",
]);
export const reviewConceptLayoutSourceEnum = pgEnum(
  "review_concept_layout_source",
  ["deterministic", "manual", "ai"],
);
export const aiJobStatusEnum = pgEnum("ai_job_status", [
  "queued",
  "running",
  "waiting_for_provider",
  "streaming",
  "completed",
  "failed",
  "cancelled",
]);
export const aiCompletionReasonEnum = pgEnum("ai_completion_reason", [
  "answered",
  "investigation_limit",
  "quota_limit",
  "cost_limit",
  "cancelled",
  "provider_failure",
  "deep_review_partial",
  "deep_review_skipped",
]);

// The finding taxonomy is adopted from alibaba/open-code-review, whose vendored
// rulebooks are written against exactly these severities and categories. Storing
// anything narrower would need a lossy translation between what a rulebook
// instructs and what a finding records.
export const findingSeverityEnum = pgEnum("finding_severity", [
  "critical",
  "high",
  "medium",
  "low",
]);
export const findingCategoryEnum = pgEnum("finding_category", [
  "bug",
  "security",
  "performance",
  "maintainability",
  "test",
  "style",
  "documentation",
  "other",
]);
export const deepReviewItemStateEnum = pgEnum("deep_review_item_state", [
  "selected",
  "completed",
  "reused",
  "failed",
  "waived",
]);
export const reviewFailureClassEnum = pgEnum("review_failure_class", [
  "provider",
  "timeout",
  "budget",
  "cancelled",
  "tool_limit",
  "unknown",
]);
export const deepReviewTerminalStateEnum = pgEnum(
  "deep_review_terminal_state",
  ["complete", "partial", "failed", "skipped"],
);
export const deepReviewFindingStateEnum = pgEnum("deep_review_finding_state", [
  "submitted",
  "anchored",
  "unanchored",
  "out_of_scope",
  "ungrounded",
  "refuted",
  "merged",
  "dropped",
]);
/** What a later review made of a finding an earlier one reported. */
/** Why a reviewer dismissed a finding. */
/** Open findings of this severity or above keep the merge check from passing. */
export const mergeCheckSeverityEnum = pgEnum("merge_check_severity", [
  "critical",
  "high",
]);
export const reviewCheckOutcomeEnum = pgEnum("review_check_outcome", [
  "passed",
  "failed",
  "inconclusive",
]);
export const findingDismissalEnum = pgEnum("finding_dismissal", [
  // The finding is mistaken about what the code does.
  "incorrect",
  // The code does it on purpose.
  "intended",
  // The finding is right, and not worth changing the code for.
  "minor",
]);

export const findingFollowUpEnum = pgEnum("finding_follow_up", [
  // The defect is still there, and the later review lists it as its own.
  "open",
  // The code no longer has the defect.
  "addressed",
  // The code it quoted is gone, and nothing shows whether the defect is.
  "outdated",
]);
export const deepReviewVerdictEnum = pgEnum("deep_review_verdict", [
  "unverified",
  "not_refuted",
  "refuted",
]);
export const anchorTierEnum = pgEnum("anchor_tier", [
  "unit_current",
  "changed_current",
  "file_current",
  "file_previous",
  "relocated",
  "ambiguous",
  "none",
]);
export const anchorSideEnum = pgEnum("anchor_side", ["current", "previous"]);
export const reviewCommentSourceEnum = pgEnum("review_comment_source", [
  "user",
  "ai",
]);
export const reviewCommentStatusEnum = pgEnum("review_comment_status", [
  "publishing",
  "published",
  "failed",
]);

export const users = createTable("user", {
  id: text().primaryKey(),
  email: varchar({ length: 320 }),
  displayName: varchar({ length: 120 }),
  imageUrl: text(),
  isAdmin: boolean().notNull().default(false),
  currentStreak: integer().notNull().default(0),
  longestStreak: integer().notNull().default(0),
  experiencePoints: integer().notNull().default(0),
  lastReviewDate: timestamp({ withTimezone: true }),
  // When the statistics above were last recomputed from the review events;
  // the daily reconciliation visits the oldest first.
  reviewStatsComputedAt: timestamp({ withTimezone: true }),
  // The workspace this person works in; their own while it is not set.
  activeWorkspaceId: uuid().references((): AnyPgColumn => workspaces.id, {
    onDelete: "set null",
  }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const workspaces = createTable("workspace", {
  id: uuid().primaryKey().defaultRandom(),
  clerkOrganizationId: text().unique(),
  ownerId: text()
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: varchar({ length: 120 }).notNull(),
  slug: varchar({ length: 80 }).notNull().unique(),
  aiMode: aiModeEnum().notNull().default("on_demand"),
  aiReviewEnabled: boolean().notNull().default(false),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const workspaceMembers = createTable(
  "workspace_member",
  {
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: varchar({ length: 24 }).notNull().default("member"),
    publishAsSelf: boolean().notNull().default(false),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    index("workspace_member_user_idx").on(t.userId),
  ],
);

/** Links that let one more person each join a workspace. */
export const workspaceInvitations = createTable(
  "workspace_invitation",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // Only the hash is kept, so a link cannot be read back.
    tokenHash: varchar({ length: 64 }).notNull().unique(),
    role: varchar({ length: 24 }).notNull(),
    createdBy: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    acceptedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("workspace_invitation_workspace_idx").on(t.workspaceId),
    index("workspace_invitation_creator_idx").on(t.createdBy),
  ],
);

export const localSessions = createTable(
  "local_session",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: varchar({ length: 64 }).notNull().unique(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    lastUsedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("local_session_user_idx").on(t.userId, t.expiresAt)],
);

/** What a person's coding agents read their reviews with. */
export const agentTokens = createTable(
  "agent_token",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    label: varchar({ length: 160 }).notNull(),
    tokenHash: varchar({ length: 64 }).notNull().unique(),
    lastUsedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("agent_token_user_idx").on(t.userId, t.createdAt)],
);

export const localBootstrapTokens = createTable("local_bootstrap_token", {
  id: uuid().primaryKey().defaultRandom(),
  tokenHash: varchar({ length: 64 }).notNull().unique(),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
  consumedAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

export const localCredentials = createTable(
  "local_credential",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: varchar({ length: 32 }).notNull(),
    label: varchar({ length: 160 }).notNull(),
    encryptedPayload: text().notNull(),
    fingerprint: varchar({ length: 64 }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("local_credential_fingerprint_idx").on(
      t.workspaceId,
      t.kind,
      t.fingerprint,
    ),
  ],
);

export const credentialAuditEvents = createTable(
  "credential_audit_event",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    actorId: text().references(() => users.id, { onDelete: "set null" }),
    credentialId: uuid(),
    action: varchar({ length: 48 }).notNull(),
    provider: varchar({ length: 32 }),
    metadata: jsonb().$type<Record<string, string | number | boolean>>(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("credential_audit_workspace_idx").on(t.workspaceId, t.createdAt),
  ],
);

export const providerConnections = createTable(
  "provider_connection",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    provider: providerEnum().notNull(),
    externalAccountId: text().notNull(),
    credentialKind: varchar({ length: 32 }).notNull().default("local_pat"),
    credentialStatus: varchar({ length: 24 }).notNull().default("active"),
    credentialFingerprint: varchar({ length: 64 }),
    displayName: varchar({ length: 160 }).notNull(),
    installationId: text(),
    localCredentialId: uuid().references(() => localCredentials.id, {
      onDelete: "set null",
    }),
    baseUrl: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("connection_credential_idx").on(
      t.workspaceId,
      t.provider,
      t.credentialFingerprint,
    ),
    uniqueIndex("github_app_installation_idx").on(t.installationId),
  ],
);

export const oauthCredentials = createTable(
  "oauth_credential",
  {
    id: uuid().primaryKey().defaultRandom(),
    connectionId: uuid()
      .notNull()
      .references(() => providerConnections.id, { onDelete: "cascade" })
      .unique(),
    encryptedAccessToken: text().notNull(),
    encryptedRefreshToken: text(),
    expiresAt: timestamp({ withTimezone: true }),
    refreshVersion: integer().notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [index("oauth_expiry_idx").on(t.expiresAt)],
);

export const providerPatCredentials = createTable("provider_pat_credential", {
  connectionId: uuid()
    .primaryKey()
    .references(() => providerConnections.id, { onDelete: "cascade" }),
  encryptedToken: text().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const userProviderCredentials = createTable(
  "user_provider_credential",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    connectionId: uuid()
      .notNull()
      .references(() => providerConnections.id, { onDelete: "cascade" }),
    provider: providerEnum().notNull(),
    credentialKind: varchar({ length: 32 }).notNull(),
    encryptedAccessToken: text().notNull(),
    encryptedRefreshToken: text(),
    expiresAt: timestamp({ withTimezone: true }),
    refreshVersion: integer().notNull().default(0),
    displayLogin: varchar({ length: 160 }).notNull(),
    externalAccountId: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("user_provider_credential_user_connection_idx").on(
      t.userId,
      t.connectionId,
    ),
    index("user_provider_credential_connection_idx").on(t.connectionId),
  ],
);

export const oauthStates = createTable("oauth_state", {
  id: uuid().primaryKey().defaultRandom(),
  workspaceId: uuid()
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  provider: providerEnum().notNull(),
  stateHash: varchar({ length: 64 }).notNull().unique(),
  encryptedVerifier: text(),
  redirectPath: text(),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
  consumedAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

export const webhookDeliveries = createTable(
  "webhook_delivery",
  {
    id: uuid().primaryKey().defaultRandom(),
    provider: providerEnum().notNull(),
    deliveryId: varchar({ length: 255 }).notNull(),
    event: varchar({ length: 120 }).notNull(),
    receivedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp({ withTimezone: true }),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    status: varchar({ length: 24 }).notNull().default("received"),
    error: text(),
  },
  (t) => [
    uniqueIndex("webhook_delivery_provider_idx").on(t.provider, t.deliveryId),
    index("webhook_delivery_expiry_idx").on(t.expiresAt),
  ],
);

export const repositories = createTable(
  "repository",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: uuid()
      .notNull()
      .references(() => providerConnections.id, {
        onDelete: "cascade",
      }),
    externalId: text().notNull(),
    owner: varchar({ length: 255 }).notNull(),
    name: varchar({ length: 255 }).notNull(),
    defaultBranch: varchar({ length: 255 }).notNull(),
    webUrl: text().notNull(),
    isPrivate: boolean().notNull().default(true),
    reviewIntakeMode: repositoryIntakeModeEnum().notNull().default("manual"),
    intakeLastAttemptAt: timestamp({ withTimezone: true }),
    intakeLastReconciledAt: timestamp({ withTimezone: true }),
    intakeLastError: text(),
    intakeOwnerId: text().references(() => users.id, {
      onDelete: "set null",
    }),
    // The member whose AI allowance pays for automatic reviews of this
    // repository, and since when. Both are set while they are on.
    automaticReviewUserId: text().references(() => users.id, {
      onDelete: "set null",
    }),
    automaticReviewEnabledAt: timestamp({ withTimezone: true }),
    automaticReviewLastError: text(),
    // The mildest finding AI reviews of this repository report.
    reviewMinimumSeverity: findingSeverityEnum().notNull().default("low"),
    // The conditions of the status ReviewDuck reports on each pull request.
    // Without any, no status is reported.
    mergeCheckSeverity: mergeCheckSeverityEnum(),
    mergeCheckSignOffs: boolean().notNull().default(false),
    mergeCheckReviewChecks: boolean().notNull().default(false),
    mergeCheckLastError: text(),
    pullRequestStateLastCheckedAt: timestamp({ withTimezone: true }),
    pullRequestStateLastError: text(),
    // Set when a synchronization ended outside its workflow while the
    // repository's retention and intake were owed. The next run to end, the
    // next intake pass or the maintenance job performs them.
    syncMaintenanceDueAt: timestamp({ withTimezone: true }),
    sourceRetentionDays: integer().notNull().default(30),
    sourceRetentionSnapshots: integer().notNull().default(5),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("repository_external_idx").on(
      t.workspaceId,
      t.connectionId,
      t.externalId,
    ),
  ],
);

export const providerWebhooks = createTable(
  "provider_webhook",
  {
    id: uuid().primaryKey().defaultRandom(),
    repositoryId: uuid()
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" })
      .unique(),
    provider: providerEnum().notNull(),
    encryptedSecret: text().notNull(),
    remoteHookIds: jsonb()
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [index("provider_webhook_provider_idx").on(t.provider)],
);

export const pullRequests = createTable(
  "pull_request",
  {
    id: uuid().primaryKey().defaultRandom(),
    repositoryId: uuid()
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    externalId: text().notNull(),
    number: integer().notNull(),
    title: text().notNull(),
    description: text(),
    authorLogin: varchar({ length: 255 }).notNull(),
    authorAvatarUrl: text(),
    authorExternalId: text(),
    reviewerExternalIds: jsonb()
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    assigneeExternalIds: jsonb()
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    sourceBranch: varchar({ length: 255 }).notNull(),
    targetBranch: varchar({ length: 255 }).notNull(),
    headSha: varchar({ length: 64 }).notNull(),
    baseSha: varchar({ length: 64 }).notNull(),
    state: pullRequestStateEnum().notNull().default("open"),
    webUrl: text().notNull(),
    additions: integer().notNull().default(0),
    deletions: integer().notNull().default(0),
    changedFiles: integer().notNull().default(0),
    labels: jsonb()
      .$type<PullRequestLabel[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    lastSyncedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /**
     * When retention last deleted this ended pull request's review analysis.
     * While it has no published snapshot, opening it rebuilds the analysis;
     * null when that never happened.
     */
    archivedAt: timestamp({ withTimezone: true }),
    /** The provider comment that holds the review summary, once posted. */
    summaryCommentExternalId: text(),
    /** The identity that posted it, which alone may edit it. */
    summaryCommentPublishedAs: varchar({ length: 24 }),
    /** The merge check status last reported to the provider. */
    mergeCheckReported: jsonb().$type<ReportedMergeCheck>(),
    /**
     * How many automatic reviews started since a person last started one.
     * Counted here because retention deletes a review with its revision.
     */
    automaticReviewsInRow: integer().notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("pull_request_external_idx").on(t.repositoryId, t.externalId),
    index("pull_request_state_idx").on(t.repositoryId, t.state),
    /**
     * Every sync, webhook delivery and queue join looks a pull request up by
     * its provider number. The pair is not unique because each monitored
     * repository branch stores a synthetic pull request numbered zero.
     */
    index("pull_request_number_idx").on(t.repositoryId, t.number),
  ],
);

/** One long-lived repository branch the workspace keeps prepared for review. */
export const repositoryBranchMonitors = createTable(
  "repository_branch_monitor",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    repositoryId: uuid()
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    /** The local review subject backed by the normal snapshot and sign-off machinery. */
    pullRequestId: uuid()
      .notNull()
      .references(() => pullRequests.id, { onDelete: "cascade" })
      .unique(),
    branch: varchar({ length: 255 }).notNull(),
    currentHeadSha: varchar({ length: 64 }),
    lastCheckedAt: timestamp({ withTimezone: true }),
    lastSyncedAt: timestamp({ withTimezone: true }),
    lastError: text(),
    createdBy: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check(
      "repository_branch_monitor_branch_check",
      sql`length(btrim(${t.branch})) > 0`,
    ),
    uniqueIndex("repository_branch_monitor_target_idx").on(
      t.repositoryId,
      t.branch,
    ),
    index("repository_branch_monitor_workspace_idx").on(
      t.workspaceId,
      t.updatedAt,
    ),
  ],
);

/** A versioned natural-language convention assigned to one monitored branch. */
export const repositoryReviewRules = createTable(
  "repository_review_rule",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    monitorId: uuid()
      .notNull()
      .references(() => repositoryBranchMonitors.id, { onDelete: "cascade" }),
    title: varchar({ length: 200 }).notNull(),
    instruction: text().notNull(),
    pathGlob: varchar({ length: 500 }).notNull().default("**/*"),
    scope: varchar({ length: 24 }).notNull().default("file"),
    severity: findingSeverityEnum().notNull().default("medium"),
    enabled: boolean().notNull().default(true),
    version: integer().notNull().default(1),
    archivedAt: timestamp({ withTimezone: true }),
    createdBy: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check(
      "repository_review_rule_content_check",
      sql`length(btrim(${t.title})) > 0 and length(btrim(${t.instruction})) > 0 and length(btrim(${t.pathGlob})) > 0`,
    ),
    check(
      "repository_review_rule_scope_check",
      sql`${t.scope} in ('file', 'repository')`,
    ),
    check("repository_review_rule_version_check", sql`${t.version} > 0`),
    index("repository_review_rule_monitor_idx").on(
      t.monitorId,
      t.archivedAt,
      t.updatedAt,
    ),
  ],
);

export const reviewQueueItems = createTable(
  "review_queue_item",
  {
    pullRequestId: uuid()
      .notNull()
      .references(() => pullRequests.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    state: reviewQueueStateEnum().notNull().default("active"),
    source: reviewQueueSourceEnum().notNull().default("manual"),
    removedAt: timestamp({ withTimezone: true }),
    removedHeadSha: varchar({ length: 64 }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    primaryKey({ columns: [t.pullRequestId, t.userId] }),
    index("review_queue_user_state_idx").on(t.userId, t.state, t.updatedAt),
  ],
);

export const reviewSnapshots = createTable(
  "review_snapshot",
  {
    id: uuid().primaryKey().defaultRandom(),
    pullRequestId: uuid()
      .notNull()
      .references(() => pullRequests.id, { onDelete: "cascade" }),
    headSha: varchar({ length: 64 }).notNull(),
    baseSha: varchar({ length: 64 }).notNull(),
    version: integer().notNull(),
    analysisVersion: integer().notNull().default(1),
    /**
     * Units a reviewer can sign off, which leaves out whole-file context
     * units. Null when the snapshot was published without counting them.
     */
    reviewableUnitCount: integer(),
    /**
     * Reviewable units flagged as requiring re-review: units a later revision
     * changed after they were first reviewed. Units new in this snapshot are
     * not counted. It is the `changed` figure of a snapshot's review progress.
     */
    changedUnitCount: integer(),
    /** Files that hold at least one reviewable unit. */
    reviewableFileCount: integer(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("snapshot_version_idx").on(t.pullRequestId, t.version)],
);

export const sourceBlobs = createTable(
  "source_blob",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    digest: varchar({ length: 64 }).notNull(),
    storage: sourceStorageEnum().notNull(),
    state: sourceBlobStateEnum().notNull().default("uploading"),
    objectKey: text(),
    customId: text(),
    byteLength: integer().notNull(),
    mediaType: varchar({ length: 160 })
      .notNull()
      .default("application/octet-stream"),
    encoding: varchar({ length: 32 }).notNull().default("utf-8"),
    error: text(),
    uploadLeaseToken: uuid(),
    uploadLeaseExpiresAt: timestamp({ withTimezone: true }),
    deletionLeaseToken: uuid(),
    deletionLeaseExpiresAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("source_blob_digest_idx").on(t.workspaceId, t.digest),
    index("source_blob_state_idx").on(t.state, t.updatedAt),
    // Orphan collection walks blobs oldest first across several states and
    // stops at its batch size, which the state-led index cannot serve in order.
    index("source_blob_updated_idx").on(t.updatedAt),
  ],
);

/** Private, expiring checkpoints for immutable provider content and file extraction. */
export const syncArtifacts = createTable(
  "sync_artifact",
  {
    repositoryId: uuid()
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    cacheKey: varchar({ length: 64 }).notNull(),
    sourceBlobId: uuid()
      .notNull()
      .references(() => sourceBlobs.id, { onDelete: "cascade" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("sync_artifact_key_idx").on(t.repositoryId, t.cacheKey),
    index("sync_artifact_blob_idx").on(t.sourceBlobId),
    index("sync_artifact_expiry_idx").on(t.expiresAt),
  ],
);

export const snapshotFiles = createTable(
  "snapshot_file",
  {
    id: uuid().primaryKey().defaultRandom(),
    snapshotId: uuid()
      .notNull()
      .references(() => reviewSnapshots.id, { onDelete: "cascade" }),
    path: text().notNull(),
    previousPath: text(),
    language: varchar({ length: 32 }).notNull(),
    changeType: sourceChangeTypeEnum().notNull(),
    currentBlobId: uuid().references(() => sourceBlobs.id, {
      onDelete: "restrict",
    }),
    previousBlobId: uuid().references(() => sourceBlobs.id, {
      onDelete: "restrict",
    }),
    additions: integer().notNull().default(0),
    deletions: integer().notNull().default(0),
    isBinary: boolean().notNull().default(false),
    skipReason: varchar({ length: 32 }),
    /**
     * The file's units in this snapshot, as `review_unit_version` ids in
     * review order. The three arrays after it run parallel to this one: entry
     * i of each describes unit i here.
     *
     * Storing membership on the file row means a snapshot that repeats most of
     * its predecessor writes only the versions that changed, and one file's
     * units are read through `snapshot_file_path_idx` without decoding the
     * rest of the snapshot.
     */
    unitIds: uuid().array(),
    /** Each unit's position in the snapshot's review order. */
    unitReviewOrders: integer().array(),
    /** Each unit's depth in the snapshot's dependency order. */
    unitDepths: integer().array(),
    /**
     * Each unit's per-snapshot flags: 1 requires re-review, 2 existed in the
     * previous snapshot, 4 is a whole-file context unit.
     */
    unitFlags: smallint().array(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Readers zip the arrays by position, which only works if they are all
    // set or all unset, are flat, and agree in length. Added NOT VALID, so it
    // binds new writes without scanning the rows that predate it.
    check(
      "snapshot_file_unit_arrays_check",
      sql`cardinality(${t.unitIds}) is not distinct from cardinality(${t.unitReviewOrders}) and cardinality(${t.unitIds}) is not distinct from cardinality(${t.unitDepths}) and cardinality(${t.unitIds}) is not distinct from cardinality(${t.unitFlags}) and coalesce(array_ndims(${t.unitIds}), 1) = 1 and coalesce(array_ndims(${t.unitReviewOrders}), 1) = 1 and coalesce(array_ndims(${t.unitDepths}), 1) = 1 and coalesce(array_ndims(${t.unitFlags}), 1) = 1`,
    ),
    uniqueIndex("snapshot_file_path_idx").on(t.snapshotId, t.path),
    index("snapshot_file_current_blob_idx").on(t.currentBlobId),
    index("snapshot_file_previous_blob_idx").on(t.previousBlobId),
  ],
);

/**
 * One immutable review unit payload, shared by every snapshot of its pull
 * request that contains it unchanged.
 *
 * A version is addressed by `payloadDigest`, the SHA-256 of every column here
 * except `id`, `pullRequestId`, `payloadDigest` and `createdAt` (see
 * `src/server/sync/unit-version.ts`). Snapshots name versions from the unit
 * arrays of their `snapshot_file` rows, which also hold what is specific to
 * one snapshot: review order, depth and flags.
 *
 * The blob columns carry no foreign key. A version's blobs are always those of
 * the `snapshot_file` rows that list it, and blob collection already checks
 * those rows, so a version no snapshot lists is never read even after its
 * blobs are gone.
 */
export const reviewUnitVersions = createTable(
  "review_unit_version",
  {
    id: uuid().primaryKey().defaultRandom(),
    pullRequestId: uuid()
      .notNull()
      .references(() => pullRequests.id, { onDelete: "cascade" }),
    payloadDigest: bytea().notNull(),
    analysisVersion: integer().notNull(),
    stableKey: text().notNull(),
    path: text().notNull(),
    language: varchar({ length: 32 }).notNull(),
    kind: symbolKindEnum().notNull(),
    name: text().notNull(),
    signature: text(),
    startLine: integer().notNull(),
    endLine: integer().notNull(),
    startByte: integer().notNull(),
    endByte: integer().notNull(),
    previousStartByte: integer(),
    previousEndByte: integer(),
    relatedRanges:
      jsonb().$type<
        Array<{
          startLine?: number;
          endLine?: number;
          previousStartLine?: number;
          previousEndLine?: number;
        }>
      >(),
    contentHash: varchar({ length: 64 }).notNull(),
    semanticHash: varchar({ length: 64 }).notNull(),
    changeType: sourceChangeTypeEnum().notNull(),
    complexity: integer().notNull(),
    changedLineCount: integer().notNull(),
    currentBlobId: uuid(),
    previousBlobId: uuid(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("review_unit_version_digest_idx").on(
      t.pullRequestId,
      t.payloadDigest,
    ),
    // Review state is keyed by the code a reviewer saw, so sign-offs and
    // waits find their versions by stable key and semantic hash. The
    // migration also INCLUDEs id and contentHash, which drizzle cannot
    // declare, so the lookup never reads the wide version rows.
    index("review_unit_version_review_key_idx").on(
      t.pullRequestId,
      t.stableKey,
      t.semanticHash,
    ),
    // Symbol peeks look declarations up by name, and file, module and binary
    // units never answer them.
    index("review_unit_version_name_idx")
      .on(t.pullRequestId, t.name)
      .where(sql`${t.kind} not in ('file', 'module', 'binary')`),
  ],
);

export const reviewConceptLayouts = createTable(
  "review_concept_layout",
  {
    id: uuid().primaryKey().defaultRandom(),
    snapshotId: uuid()
      .notNull()
      .references(() => reviewSnapshots.id, { onDelete: "cascade" }),
    userId: text().references(() => users.id, { onDelete: "cascade" }),
    source: reviewConceptLayoutSourceEnum().notNull(),
    version: integer().notNull().default(1),
    /**
     * The layout whose concepts this one shows. A personal layout that only
     * locks the baseline points at it instead of copying its concepts.
     */
    baseLayoutId: uuid(),
    lockedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("review_concept_baseline_idx")
      .on(t.snapshotId)
      .where(sql`${t.userId} is null`),
    uniqueIndex("review_concept_personal_idx")
      .on(t.snapshotId, t.userId)
      .where(sql`${t.userId} is not null`),
    // The unique snapshot indexes are partial, so deleting a snapshot needs a
    // plain one to find every layout it cascades to.
    index("review_concept_layout_snapshot_idx").on(t.snapshotId),
    // Deleting a layout finds the layouts based on it through this index.
    index("review_concept_layout_base_layout_idx").on(t.baseLayoutId),
    foreignKey({
      columns: [t.baseLayoutId],
      foreignColumns: [t.id],
      name: "review_concept_layout_base_layout_fk",
    }).onDelete("cascade"),
  ],
);

export const reviewConcepts = createTable(
  "review_concept",
  {
    id: uuid().primaryKey().defaultRandom(),
    layoutId: uuid()
      .notNull()
      .references(() => reviewConceptLayouts.id, { onDelete: "cascade" }),
    stableKey: text().notNull(),
    title: text().notNull(),
    rationale: text(),
    reviewOrder: integer().notNull(),
    changedLineCount: integer().notNull(),
    fileCount: integer().notNull(),
    oversized: boolean().notNull().default(false),
    /**
     * The concept's units as `review_unit_version` ids, in member order: a
     * unit's position here is its `memberOrder`.
     */
    memberUnitIds: uuid().array(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("review_concept_key_idx").on(t.layoutId, t.stableKey),
    uniqueIndex("review_concept_order_idx").on(t.layoutId, t.reviewOrder),
    // A concept dependency carries its layout so both of its ends can be
    // tied to that layout, which needs the pair to be referenceable.
    uniqueIndex("review_concept_scope_idx").on(t.id, t.layoutId),
  ],
);

export const reviewConceptDependencies = createTable(
  "review_concept_dependency",
  {
    // An edge belongs to one layout, and carrying it lets both endpoints be
    // reached through the pair the concept is unique on. Without it the two
    // ends are only known to be concepts, and an edge could join a concept of
    // one layout to a concept of another.
    layoutId: uuid()
      .notNull()
      .references(() => reviewConceptLayouts.id, { onDelete: "cascade" }),
    conceptId: uuid().notNull(),
    dependencyId: uuid().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.conceptId, t.dependencyId] }),
    // The primary key only covers the dependent side of the edge, so the
    // dependency side needs its own index for cascading concept deletes.
    index("review_concept_dependency_dependency_idx").on(t.dependencyId),
    // Replacing or deleting a layout cascades to its edges by layout alone.
    index("review_concept_dependency_layout_idx").on(t.layoutId),
    foreignKey({
      columns: [t.conceptId, t.layoutId],
      foreignColumns: [reviewConcepts.id, reviewConcepts.layoutId],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.dependencyId, t.layoutId],
      foreignColumns: [reviewConcepts.id, reviewConcepts.layoutId],
    }).onDelete("cascade"),
  ],
);

/**
 * One snapshot's whole unit dependency graph in one row.
 *
 * A repository snapshot holds about a million unit dependencies, most of them
 * repeated from the snapshot before. Encoded as one row they are written once
 * per snapshot, in a few hundred kilobytes, and leave with it in one delete.
 * `graph` numbers units by their position in the snapshot ordered by
 * `reviewOrder`, then `stableKey`, never by id (see
 * `src/server/review/unit-dependency-graph.ts`), and
 * `unitCount` and `edgeCount` record its size, so a graph that no longer
 * matches its snapshot's units is refused rather than misread.
 */
export const reviewSnapshotDependencyGraphs = createTable(
  "review_snapshot_dependency_graph",
  {
    snapshotId: uuid()
      .primaryKey()
      .references(() => reviewSnapshots.id, { onDelete: "cascade" }),
    unitCount: integer().notNull(),
    edgeCount: integer().notNull(),
    graph: bytea().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
);

export const signOffs = createTable(
  "sign_off",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    semanticHash: varchar({ length: 64 }).notNull(),
    /**
     * The review subject the sign-off belongs to. With `stableKey` and
     * `semanticHash` it names the reviewed code in any snapshot of that
     * subject: its review key, which `sign_off_review_key_check` requires.
     */
    pullRequestId: uuid(),
    stableKey: text(),
    /** The `review_unit_version` the reviewer signed off, kept for audit. */
    unitVersionId: uuid(),
    note: text(),
    durationSeconds: integer().notNull().default(0),
    signedOffAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    invalidatedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index("sign_off_user_date_idx").on(t.userId, t.signedOffAt),
    // Deleting a pull request removes its sign-offs, active or not, through
    // this index; the review key index below only holds active ones.
    index("sign_off_pull_request_idx").on(t.pullRequestId),
    // A reviewer's active sign-off on a unit is found by the code it names,
    // and a reviewer holds at most one active sign-off on any code.
    uniqueIndex("sign_off_review_key_unique_idx")
      .on(t.pullRequestId, t.userId, t.stableKey, t.semanticHash)
      .where(sql`${t.invalidatedAt} is null`),
    foreignKey({
      columns: [t.pullRequestId],
      foreignColumns: [pullRequests.id],
      name: "sign_off_pull_request_fk",
    }).onDelete("cascade"),
    check(
      "sign_off_review_key_check",
      sql`${t.pullRequestId} is not null and ${t.stableKey} is not null`,
    ),
  ],
);

/**
 * One review a reviewer completed, independent of the units it was saved on.
 *
 * Sign-offs are deleted with their pull request; a review event is written
 * once when the reviewer signs off and is only invalidated when they take
 * that review back, so lifetime statistics survive the pull request.
 *
 * A carried-over event stands for a review day, and the experience earned on
 * it, whose sign-off rows were pruned before review events existed. It has an
 * empty semantic hash, no duration and no complexity; it counts toward
 * experience, review days, streaks and the latest review date but is not a
 * review itself, and it is never invalidated.
 */
export const reviewEvents = createTable(
  "review_event",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    semanticHash: varchar({ length: 64 }).notNull(),
    signedOffAt: timestamp({ withTimezone: true }).notNull(),
    durationSeconds: integer().notNull(),
    complexity: integer().notNull(),
    experience: integer().notNull(),
    carriedOver: boolean().notNull().default(false),
    invalidatedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    uniqueIndex("review_event_key_idx").on(
      t.userId,
      t.signedOffAt,
      t.semanticHash,
      t.durationSeconds,
    ),
    // Lifetime totals and the review-day walk read only a reviewer's active
    // events, so they are answered from this index alone.
    index("review_event_active_idx")
      .on(
        t.userId,
        t.signedOffAt,
        t.durationSeconds,
        t.experience,
        t.carriedOver,
      )
      .where(sql`${t.invalidatedAt} is null`),
  ],
);

export const aiPrompts = createTable("ai_prompt", {
  key: varchar({ length: 128 }).primaryKey(),
  body: text().notNull(),
  updatedByUserId: text().references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const aiPreferences = createTable("ai_preference", {
  id: uuid().primaryKey().defaultRandom(),
  workspaceId: uuid()
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" })
    .unique(),
  selectedModel: varchar({ length: 255 }).notNull().default(""),
  mode: aiModeEnum().notNull().default("on_demand"),
  reviewPullRequests: boolean().notNull().default(false),
  autoPublishFindings: boolean().notNull().default(false),
  publishReviewSummary: boolean().notNull().default(false),
  maxReviewTokens: integer(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const localAiConfigurations = createTable("local_ai_configuration", {
  id: uuid().primaryKey().defaultRandom(),
  workspaceId: uuid()
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" })
    .unique(),
  provider: varchar({ length: 48 }).notNull(),
  model: varchar({ length: 160 }).notNull(),
  encryptedConfiguration: text().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const managedAiCredentials = createTable(
  "managed_ai_credential",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    provider: varchar({ length: 48 }).notNull(),
    providerKeyId: text().notNull(),
    encryptedCredential: text().notNull(),
    monthlyLimitMicroUsd: bigint({ mode: "number" }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("managed_ai_credential_workspace_provider_idx").on(
      t.workspaceId,
      t.provider,
    ),
  ],
);

export const managedAiModels = createTable("managed_ai_model", {
  modelId: varchar({ length: 255 }).primaryKey(),
  name: varchar({ length: 255 }).notNull(),
  contextLength: integer().notNull(),
  promptNanoUsdPerToken: bigint({ mode: "number" }).notNull(),
  completionNanoUsdPerToken: bigint({ mode: "number" }).notNull(),
  supportsTools: boolean().notNull(),
  synchronizedAt: timestamp({ withTimezone: true }).notNull(),
});

export const workflowRuns = createTable(
  "workflow_run",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    providerRunId: text().notNull().unique(),
    kind: varchar({ length: 48 }).notNull(),
    status: workflowRunStatusEnum().notNull().default("queued"),
    targetId: uuid(),
    deploymentId: text(),
    error: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp({ withTimezone: true }),
    completedAt: timestamp({ withTimezone: true }),
  },
  (t) => [index("workflow_run_target_idx").on(t.kind, t.targetId, t.createdAt)],
);

/** One durable synchronization of a monitored repository branch. */
export const repositoryBranchSyncRuns = createTable(
  "repository_branch_sync_run",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    monitorId: uuid()
      .notNull()
      .references(() => repositoryBranchMonitors.id, { onDelete: "cascade" }),
    workflowRunId: uuid().references(() => workflowRuns.id, {
      onDelete: "set null",
    }),
    workflowStartToken: uuid(),
    workflowStartLeaseExpiresAt: timestamp({ withTimezone: true }),
    status: workflowRunStatusEnum().notNull().default("queued"),
    progress: integer().notNull().default(0),
    force: boolean().notNull().default(false),
    // An automatic check waits until the branch stops moving: the run starts
    // once this passes, or at once when someone checks the branch by hand.
    deferredUntil: timestamp({ withTimezone: true }),
    error: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp({ withTimezone: true }),
    completedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index("repository_branch_sync_monitor_idx").on(
      t.monitorId,
      t.status,
      t.createdAt,
    ),
    index("repository_branch_sync_workspace_idx").on(
      t.workspaceId,
      t.status,
      t.createdAt,
    ),
  ],
);

export const syncRuns = createTable(
  "sync_run",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    repositoryId: uuid()
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    pullRequestNumber: integer().notNull(),
    workflowRunId: uuid().references(() => workflowRuns.id, {
      onDelete: "set null",
    }),
    workflowStartToken: uuid(),
    workflowStartLeaseExpiresAt: timestamp({ withTimezone: true }),
    status: workflowRunStatusEnum().notNull().default("queued"),
    progress: integer().notNull().default(0),
    resultSnapshotId: uuid().references(() => reviewSnapshots.id, {
      onDelete: "set null",
    }),
    snapshotCreated: boolean(),
    verifySources: boolean().notNull().default(false),
    requestVersion: integer().notNull().default(1),
    // An automatic request waits until the pull request stops moving: the
    // run starts once this passes, or at once when a reviewer asks for it.
    deferredUntil: timestamp({ withTimezone: true }),
    // A push that arrived while this run was analyzing. Once the run ends, a
    // follow-up run waits for the pushes to settle and reads the newest head.
    followUpRequestedAt: timestamp({ withTimezone: true }),
    // When a reviewer last asked for this run. Such a run reads every push
    // that arrives while it analyzes before it ends, and never waits.
    reviewerRequestedAt: timestamp({ withTimezone: true }),
    // How many automatic follow-ups in a row led to this run, so a pull
    // request that keeps moving cannot chain analyses without end.
    followUpCount: integer(),
    attempt: integer().notNull().default(0),
    metrics: jsonb().$type<{
      sourceReused: number;
      sourceDownloaded: number;
      analysisReused: number;
      analysisExtracted: number;
      elapsedMilliseconds: number;
    }>(),
    error: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp({ withTimezone: true }),
    completedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index("sync_run_repository_idx").on(
      t.repositoryId,
      t.pullRequestNumber,
      t.createdAt,
    ),
    // Dashboards poll for the workspace's queued and running runs, which
    // otherwise scans the whole run history on every poll.
    index("sync_run_workspace_idx").on(t.workspaceId, t.status, t.createdAt),
    // The recent-failure poll constrains a createdAt window without a status,
    // so it needs createdAt adjacent to the workspace to seek the window in
    // order and stop at the limit rather than sorting the matches.
    index("sync_run_workspace_recent_idx").on(
      t.workspaceId,
      t.createdAt.desc(),
    ),
    // Deleting a snapshot clears the runs that produced it.
    index("sync_run_result_snapshot_idx")
      .on(t.resultSnapshotId)
      .where(sql`${t.resultSnapshotId} is not null`),
    // Few runs ever hold a pending follow-up; intake and maintenance look
    // them up without reading the run history.
    index("sync_run_pending_follow_up_idx")
      .on(t.repositoryId)
      .where(sql`${t.followUpRequestedAt} is not null`),
  ],
);

export const syncQueueRequests = createTable(
  "sync_queue_request",
  {
    syncRunId: uuid()
      .notNull()
      .references(() => syncRuns.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: reviewQueueSourceEnum().notNull(),
    explicit: boolean().notNull().default(false),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.syncRunId, t.userId] })],
);

export const aiJobs = createTable(
  "ai_job",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    pullRequestId: uuid()
      .notNull()
      .references(() => pullRequests.id, { onDelete: "cascade" }),
    snapshotId: uuid()
      .notNull()
      .references(() => reviewSnapshots.id, { onDelete: "cascade" }),
    /** The `review_unit_version` a unit-scoped job reviews. */
    unitVersionId: uuid(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: aiJobKindEnum().notNull(),
    /** Whether a new revision started this review rather than a person. */
    automatic: boolean().notNull().default(false),
    question: text(),
    focusLine: integer(),
    threadId: uuid(),
    /**
     * Stable identity supplied by the client for one logical reviewer request.
     *
     * It is nullable for automatic jobs and rows created by older clients.
     * Question retries reuse it so a repeated POST resolves to the same job.
     */
    clientRequestId: uuid(),
    /**
     * The concept layout a clustering run proposes for, as `<id>:<version>`.
     *
     * `question`, `focusLine`, and `threadId` describe reviewer conversations;
     * clustering jobs keep their independent layout identity here.
     */
    layoutKey: text(),
    /**
     * The deep-review parent this job belongs to, null on the parent itself.
     *
     * Partitioning the four durability tables by jobId already isolates each
     * child transcript, so a child needs no sequence banding of its own.
     */
    parentJobId: uuid(),
    ruleConfigDigest: varchar({ length: 64 }),
    /** Whether this run reviews a PR delta or an entire repository snapshot. */
    reviewScope: varchar({ length: 32 }).notNull().default("pull_request"),
    /** Separates general defect discovery from user-authored compliance rules. */
    reviewPurpose: varchar({ length: 24 }).notNull().default("code"),
    /** Immutable rule copies keep compliance history meaningful after edits. */
    reviewRules:
      jsonb().$type<
        Array<{
          id: string;
          version: number;
          title: string;
          instruction: string;
          pathGlob: string;
          scope: "file" | "repository";
          severity: "critical" | "high" | "medium" | "low";
        }>
      >(),
    deepReviewTerminalState: deepReviewTerminalStateEnum(),
    runFailureClass: reviewFailureClassEnum(),
    agentVersion: integer().notNull().default(1),
    status: aiJobStatusEnum().notNull().default("queued"),
    workflowRunId: uuid().references(() => workflowRuns.id, {
      onDelete: "set null",
    }),
    workflowStartToken: uuid(),
    workflowStartLeaseExpiresAt: timestamp({ withTimezone: true }),
    progress: integer().notNull().default(0),
    completionReason: aiCompletionReasonEnum(),
    model: varchar({ length: 255 }),
    provider: varchar({ length: 64 }),
    result: jsonb().$type<{
      summary: string;
      commentProposals?: Array<{
        body: string;
        path: string;
        line: number;
      }>;
      annotations: Array<{
        title: string;
        body: string;
        path: string;
        line: number;
        endLine?: number;
      }>;
      findings: Array<{
        severity: "info" | "warning" | "critical";
        title: string;
        body: string;
        path?: string;
        line?: number;
      }>;
      concepts?: Array<{
        title: string;
        rationale: string;
        memberUnitIds: string[];
      }>;
    }>(),
    error: text(),
    reservedInputTokens: integer().notNull().default(0),
    reservedOutputTokens: integer().notNull().default(0),
    inputTokens: integer().notNull().default(0),
    outputTokens: integer().notNull().default(0),
    cacheReadTokens: integer().notNull().default(0),
    cacheWriteTokens: integer().notNull().default(0),
    totalTokens: integer().notNull().default(0),
    reservedMicroUsd: bigint({ mode: "number" }).notNull().default(0),
    actualMicroUsd: bigint({ mode: "number" }).notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp({ withTimezone: true }),
    completedAt: timestamp({ withTimezone: true }),
    cancelledAt: timestamp({ withTimezone: true }),
    quotaSettledAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    check(
      "ai_job_review_scope_check",
      sql`${t.reviewScope} in ('pull_request', 'repository_snapshot')`,
    ),
    check(
      "ai_job_review_purpose_check",
      sql`${t.reviewPurpose} in ('code', 'compliance')`,
    ),
    check(
      "ai_job_question_context_check",
      sql`(
        (${t.question} is null and ${t.focusLine} is null and ${t.threadId} is null)
        or
        (${t.question} is not null and ${t.focusLine} is not null and ${t.threadId} is not null)
      )`,
    ),
    index("ai_job_review_lookup_idx").on(
      t.pullRequestId,
      t.snapshotId,
      t.userId,
      t.kind,
      t.createdAt,
    ),
    index("ai_job_snapshot_idx").on(t.snapshotId),
    uniqueIndex("ai_job_client_request_idx").on(t.userId, t.clientRequestId),
    foreignKey({
      columns: [t.parentJobId],
      foreignColumns: [t.id],
      name: "ai_job_parent_fk",
    }).onDelete("cascade"),
    index("ai_job_parent_idx").on(t.parentJobId),
    // Monthly usage reads every unsettled top-level job of one account on each
    // page load and AI start. Settled jobs and deep-review children never
    // match, so the index stays as small as the work in flight.
    index("ai_job_unsettled_user_idx")
      .on(t.userId, t.createdAt)
      .where(sql`${t.parentJobId} is null and ${t.quotaSettledAt} is null`),
    // A coverage item carries the parent it belongs to and names the child that
    // reviews it. That pair is only checkable if the run a child belongs to can
    // be reached through the child itself.
    uniqueIndex("ai_job_parent_scope_idx").on(t.id, t.parentJobId),
    // Collecting a version deletes the unit jobs run on it. Only unit jobs
    // name a version, and the cascade's equality implies the predicate.
    index("ai_job_unit_version_idx")
      .on(t.unitVersionId)
      .where(sql`${t.unitVersionId} is not null`),
    foreignKey({
      columns: [t.unitVersionId],
      foreignColumns: [reviewUnitVersions.id],
      name: "ai_job_unit_version_fk",
    }).onDelete("cascade"),
  ],
);

export const aiStreamLeases = createTable(
  "ai_stream_lease",
  {
    id: uuid().primaryKey().defaultRandom(),
    jobId: uuid()
      .notNull()
      .references(() => aiJobs.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("ai_stream_lease_user_idx").on(t.userId, t.expiresAt),
    index("ai_stream_lease_expiry_idx").on(t.expiresAt),
  ],
);

export const aiJobTurns = createTable(
  "ai_job_turn",
  {
    id: uuid().primaryKey().defaultRandom(),
    jobId: uuid()
      .notNull()
      .references(() => aiJobs.id, { onDelete: "cascade" }),
    sequence: integer().notNull(),
    role: varchar({ length: 16 }).notNull(),
    encryptedContent: text().notNull(),
    inputTokens: integer().notNull().default(0),
    outputTokens: integer().notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("ai_job_turn_sequence_idx").on(t.jobId, t.sequence)],
);

export const aiJobToolCalls = createTable(
  "ai_job_tool_call",
  {
    id: uuid().primaryKey().defaultRandom(),
    jobId: uuid()
      .notNull()
      .references(() => aiJobs.id, { onDelete: "cascade" }),
    turnSequence: integer().notNull(),
    toolCallId: varchar({ length: 255 }).notNull(),
    toolName: varchar({ length: 80 }).notNull(),
    encryptedInput: text().notNull(),
    encryptedOutput: text(),
    status: varchar({ length: 24 }).notNull().default("running"),
    durationMs: integer(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    uniqueIndex("ai_job_tool_call_id_idx").on(t.jobId, t.toolCallId),
    index("ai_job_tool_turn_idx").on(t.jobId, t.turnSequence),
  ],
);

export const aiJobEvidence = createTable(
  "ai_job_evidence",
  {
    id: uuid().primaryKey().defaultRandom(),
    jobId: uuid()
      .notNull()
      .references(() => aiJobs.id, { onDelete: "cascade" }),
    snapshotFileId: uuid().references(() => snapshotFiles.id, {
      onDelete: "cascade",
    }),
    sourceBlobId: uuid()
      .notNull()
      .references(() => sourceBlobs.id, { onDelete: "restrict" }),
    path: text().notNull(),
    digest: varchar({ length: 64 }).notNull(),
    startByte: integer().notNull(),
    endByte: integer().notNull(),
    startLine: integer().notNull(),
    endLine: integer().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ai_job_evidence_range_idx").on(
      t.jobId,
      t.sourceBlobId,
      t.startByte,
      t.endByte,
    ),
    index("ai_job_evidence_path_idx").on(t.jobId, t.path),
    // Snapshot-file deletion cascades here, and a source blob can only be
    // collected once no evidence range still points at it.
    index("ai_job_evidence_snapshot_file_idx").on(t.snapshotFileId),
    index("ai_job_evidence_source_blob_idx").on(t.sourceBlobId),
    // A finding grounds itself on the ranges its own agent read, so the job a
    // range was recorded under has to be reachable through the range itself.
    uniqueIndex("ai_job_evidence_job_scope_idx").on(t.id, t.jobId),
  ],
);

/**
 * The sealed coverage denominator: one row per file the run committed to
 * reviewing, written before any concurrency exists.
 *
 * Freezing the set up front is what lets a run report `partial` truthfully. A
 * denominator that could still grow while agents were running would make every
 * completeness claim a guess.
 */
export const aiReviewItems = createTable(
  "ai_review_item",
  {
    id: uuid().primaryKey().defaultRandom(),
    parentJobId: uuid()
      .notNull()
      .references(() => aiJobs.id, { onDelete: "cascade" }),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    childJobId: uuid().references(() => aiJobs.id, { onDelete: "set null" }),
    path: text().notNull(),
    changeType: varchar({ length: 24 }).notNull(),
    changedLineCount: integer().notNull().default(0),
    state: deepReviewItemStateEnum().notNull().default("selected"),
    failureClass: reviewFailureClassEnum(),
    reason: text(),
    fingerprint: varchar({ length: 64 }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("ai_review_item_path_idx").on(t.parentJobId, t.path),
    index("ai_review_item_reuse_idx").on(t.workspaceId, t.fingerprint),
    index("ai_review_item_state_idx").on(t.parentJobId, t.state),
    // Reaching the child job through the parent the item already claims is what
    // keeps a run's denominator its own: an item cannot hand its file to an
    // agent running under a different review. A waived item names no child, and
    // MATCH SIMPLE leaves a pair with a null in it unchecked, so only an item
    // that actually claims an agent is held to the run it belongs to.
    foreignKey({
      columns: [t.childJobId, t.parentJobId],
      foreignColumns: [aiJobs.id, aiJobs.parentJobId],
    }).onDelete("cascade"),
    // A finding names the job that produced it, and that claim is only
    // trustworthy if the item's own agent can be reached through the pair.
    uniqueIndex("ai_review_item_child_scope_idx").on(t.id, t.childJobId),
    // Deleting a job checks both keys that name it as an item's agent. Without
    // an index leading with the child each check reads every item.
    index("ai_review_item_child_job_idx").on(t.childJobId),
  ],
);

/**
 * One reported finding, retained whatever becomes of it.
 *
 * A refuted or ungrounded finding keeps its row so a discard stays auditable
 * rather than silently vanishing. Content is vault-sealed because
 * `existingCode` is a verbatim source excerpt, and every other column in this
 * schema holding model-visible repository content is sealed too.
 */
export const aiReviewFindings = createTable(
  "ai_review_finding",
  {
    id: varchar({ length: 64 }).primaryKey(),
    itemId: uuid()
      .notNull()
      .references(() => aiReviewItems.id, { onDelete: "cascade" }),
    jobId: uuid()
      .notNull()
      .references(() => aiJobs.id, { onDelete: "cascade" }),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // Null for a cross-file survey finding, which names its locations in
    // ai_review_finding_location instead.
    path: text(),
    severity: findingSeverityEnum().notNull(),
    category: findingCategoryEnum().notNull(),
    encryptedContent: text().notNull(),
    state: deepReviewFindingStateEnum().notNull().default("submitted"),
    verdict: deepReviewVerdictEnum().notNull().default("unverified"),
    verdictReason: text(),
    anchorTier: anchorTierEnum(),
    anchorSide: anchorSideEnum(),
    startLine: integer(),
    endLine: integer(),
    anchorAmbiguous: boolean().notNull().default(false),
    /** The `review_unit_version` the finding is anchored to, if any. */
    unitVersionId: uuid(),
    mergedIntoId: varchar({ length: 64 }),
    orderIndex: integer(),
    /** An earlier review of the pull request already reported it. */
    reportedBefore: boolean().notNull().default(false),
    /** The earlier review's finding that this one continues. */
    earlierFindingId: varchar({ length: 64 }),
    /** The comment an earlier review's report of it was published in. */
    commentId: uuid(),
    /** Why the reviewer dismissed it; null while it stands. */
    dismissal: findingDismissalEnum(),
    /** What the next review made of it, once there is one. */
    followUp: findingFollowUpEnum(),
    /** The review that followed it up. */
    followUpJobId: uuid(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("ai_review_finding_item_idx").on(t.itemId),
    index("ai_review_finding_job_idx").on(t.jobId),
    index("ai_review_finding_state_idx").on(t.itemId, t.state),
    // Deleting a finding detaches the duplicates merged into it. Few findings
    // are merged, so the index holds only those.
    index("ai_review_finding_merged_idx")
      .on(t.mergedIntoId)
      .where(sql`${t.mergedIntoId} is not null`),
    foreignKey({
      columns: [t.mergedIntoId],
      foreignColumns: [t.id],
      name: "ai_review_finding_merged_fk",
    }).onDelete("set null"),
    // A finding is only as trustworthy as the agent that reported it, so the
    // job it names has to be the very agent its item claims. Reaching the item
    // through that pair is what stops one file's agent from filing against
    // another file, and stops a finding from outliving the item's agent.
    foreignKey({
      columns: [t.itemId, t.jobId],
      foreignColumns: [aiReviewItems.id, aiReviewItems.childJobId],
    }).onDelete("cascade"),
    // Evidence links carry the job as well, and that copy is only trustworthy
    // if it can be tied back to the finding.
    uniqueIndex("ai_review_finding_job_scope_idx").on(t.id, t.jobId),
    // Collecting a version clears the findings anchored to it.
    index("ai_review_finding_unit_version_idx")
      .on(t.unitVersionId)
      .where(sql`${t.unitVersionId} is not null`),
    foreignKey({
      columns: [t.unitVersionId],
      foreignColumns: [reviewUnitVersions.id],
      name: "ai_review_finding_unit_version_fk",
    }).onDelete("set null"),
    // Deleting a finding detaches the ones that continue it.
    index("ai_review_finding_earlier_idx")
      .on(t.earlierFindingId)
      .where(sql`${t.earlierFindingId} is not null`),
    foreignKey({
      columns: [t.earlierFindingId],
      foreignColumns: [t.id],
      name: "ai_review_finding_earlier_fk",
    }).onDelete("set null"),
    // A review lists what it followed up, and deleting one releases it.
    index("ai_review_finding_follow_up_idx")
      .on(t.followUpJobId)
      .where(sql`${t.followUpJobId} is not null`),
    foreignKey({
      columns: [t.followUpJobId],
      foreignColumns: [aiJobs.id],
      name: "ai_review_finding_follow_up_fk",
    }).onDelete("set null"),
    index("ai_review_finding_comment_idx")
      .on(t.commentId)
      .where(sql`${t.commentId} is not null`),
    foreignKey({
      columns: [t.commentId],
      foreignColumns: [reviewComments.id],
      name: "ai_review_finding_comment_fk",
    }).onDelete("set null"),
  ],
);

/**
 * What a repository's reviews learned from a finding somebody dismissed.
 *
 * It outlives the finding, whose review is deleted with its pull request. The
 * wording is sealed because a finding may quote the code it is about.
 */
export const repositoryLearnings = createTable(
  "repository_learning",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    repositoryId: uuid()
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    /** The dismissed finding, while its review is kept. */
    findingId: varchar({ length: 64 }).references(() => aiReviewFindings.id, {
      onDelete: "set null",
    }),
    dismissal: findingDismissalEnum().notNull(),
    /** The file the finding was about; null when it was about several. */
    path: text(),
    encryptedContent: text().notNull(),
    createdBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("repository_learning_finding_unique").on(t.findingId),
    index("repository_learning_repository_idx").on(t.repositoryId, t.createdAt),
    index("repository_learning_workspace_idx").on(t.workspaceId),
    index("repository_learning_creator_idx").on(t.createdBy),
  ],
);

/** What a team wants each pull request of a repository held against. */
export const reviewChecks = createTable(
  "review_check",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    repositoryId: uuid()
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    /** The name and the instructions. */
    encryptedContent: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("review_check_repository_idx").on(t.repositoryId, t.createdAt),
    index("review_check_workspace_idx").on(t.workspaceId),
  ],
);

/** What one AI review concluded about each check. */
export const reviewCheckResults = createTable(
  "review_check_result",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The review, not one of its file or survey jobs. */
    jobId: uuid()
      .notNull()
      .references(() => aiJobs.id, { onDelete: "cascade" }),
    /** Null once the check was removed or asks something else. */
    checkId: uuid().references(() => reviewChecks.id, { onDelete: "set null" }),
    position: integer().notNull(),
    outcome: reviewCheckOutcomeEnum().notNull(),
    /** The check's name at the time and the explanation. */
    encryptedContent: text().notNull(),
    /** Set while a reviewer accepts the pull request despite the outcome. */
    acceptedAt: timestamp({ withTimezone: true }),
    acceptedBy: text().references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    uniqueIndex("review_check_result_position_unique").on(t.jobId, t.position),
    index("review_check_result_check_idx").on(t.checkId),
    index("review_check_result_workspace_idx").on(t.workspaceId),
    index("review_check_result_accepter_idx").on(t.acceptedBy),
  ],
);

/**
 * The per-file locations of a cross-file finding.
 *
 * A survey finding spans files by construction, so it anchors once per named
 * location and surfaces on the first that resolves. `position` preserves the
 * order the model named them in, which decides which location resolves first
 * and therefore where the finding surfaces.
 */
export const aiReviewFindingLocations = createTable(
  "ai_review_finding_location",
  {
    id: uuid().primaryKey().defaultRandom(),
    findingId: varchar({ length: 64 })
      .notNull()
      .references(() => aiReviewFindings.id, { onDelete: "cascade" }),
    position: integer().notNull(),
    path: text().notNull(),
    encryptedExistingCode: text().notNull(),
    anchorTier: anchorTierEnum(),
    anchorSide: anchorSideEnum(),
    startLine: integer(),
    endLine: integer(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ai_review_finding_location_idx").on(t.findingId, t.position),
  ],
);

/** Ties a finding to the byte ranges its agent provably read. */
export const aiReviewFindingEvidence = createTable(
  "ai_review_finding_evidence",
  {
    findingId: varchar({ length: 64 }).notNull(),
    evidenceId: uuid().notNull(),
    // Grounding means one agent read the range it cites. Carrying the job lets
    // both ends be reached through it, so a link cannot ground a finding on
    // text a different agent read.
    jobId: uuid()
      .notNull()
      .references(() => aiJobs.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.findingId, t.evidenceId] }),
    index("ai_review_finding_evidence_idx").on(t.evidenceId),
    // The primary key leads with findingId and the other index covers evidence,
    // so neither serves a job delete: without this one the referential trigger
    // scans every link row for each job a snapshot prune removes.
    index("ai_review_finding_evidence_job_idx").on(t.jobId),
    foreignKey({
      columns: [t.findingId, t.jobId],
      foreignColumns: [aiReviewFindings.id, aiReviewFindings.jobId],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.evidenceId, t.jobId],
      foreignColumns: [aiJobEvidence.id, aiJobEvidence.jobId],
    }).onDelete("cascade"),
  ],
);

export const aiJobChunks = createTable(
  "ai_job_chunk",
  {
    id: uuid().primaryKey().defaultRandom(),
    jobId: uuid()
      .notNull()
      .references(() => aiJobs.id, { onDelete: "cascade" }),
    sequence: integer().notNull(),
    kind: varchar({ length: 24 }).notNull(),
    encryptedContent: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("ai_job_chunk_sequence_idx").on(t.jobId, t.sequence)],
);

export const aiUsageLedger = createTable(
  "ai_usage_ledger",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    jobId: uuid().references(() => aiJobs.id, { onDelete: "set null" }),
    month: varchar({ length: 7 }).notNull(),
    kind: varchar({ length: 24 }).notNull(),
    microUsd: bigint({ mode: "number" }).notNull(),
    inputTokens: integer().notNull().default(0),
    outputTokens: integer().notNull().default(0),
    providerReference: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ai_usage_ledger_job_kind_idx").on(t.jobId, t.kind),
    index("ai_usage_ledger_workspace_month_idx").on(t.workspaceId, t.month),
  ],
);

export const semanticArtifacts = createTable(
  "semantic_artifact",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    repositoryId: uuid()
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    commitSha: varchar({ length: 64 }).notNull(),
    digest: varchar({ length: 64 }).notNull(),
    sourceBlobId: uuid()
      .notNull()
      .references(() => sourceBlobs.id, { onDelete: "restrict" }),
    status: semanticArtifactStatusEnum().notNull().default("uploading"),
    byteLength: integer().notNull(),
    error: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    validatedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    uniqueIndex("semantic_artifact_revision_idx").on(
      t.repositoryId,
      t.commitSha,
    ),
    // A source blob can only be collected once no artifact still points at it.
    index("semantic_artifact_source_blob_idx").on(t.sourceBlobId),
  ],
);

export const semanticUploadCredentials = createTable(
  "semantic_upload_credential",
  {
    id: uuid().primaryKey().defaultRandom(),
    repositoryId: uuid()
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    tokenHash: text().notNull(),
    label: varchar({ length: 160 }).notNull(),
    revokedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp({ withTimezone: true }),
  },
  (t) => [index("semantic_upload_repository_idx").on(t.repositoryId)],
);

/** What a team's linters and scanners reported about one revision. */
export const scanReports = createTable(
  "scan_report",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    repositoryId: uuid()
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    commitSha: varchar({ length: 64 }).notNull(),
    tool: varchar({ length: 120 }).notNull(),
    /** Tells apart several runs of one tool on one revision. */
    category: varchar({ length: 200 }).notNull(),
    /** The compressed results. */
    encryptedResults: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("scan_report_revision_idx").on(
      t.repositoryId,
      t.commitSha,
      t.tool,
      t.category,
    ),
    index("scan_report_workspace_idx").on(t.workspaceId),
    index("scan_report_created_idx").on(t.createdAt),
  ],
);

export const reviewComments = createTable(
  "review_comment",
  {
    id: uuid().primaryKey().defaultRandom(),
    /** The review subject the comment was written on. */
    pullRequestId: uuid(),
    /** The file the comment was written on. */
    path: text(),
    /**
     * The `review_unit_version` the comment was written on. Cleared rather
     * than cascaded when the version is collected, so the authorship ledger
     * outlives it.
     */
    unitVersionId: uuid(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    aiJobId: uuid().references(() => aiJobs.id, { onDelete: "set null" }),
    aiFindingIndex: integer(),
    source: reviewCommentSourceEnum().notNull(),
    body: text().notNull(),
    line: integer().notNull(),
    status: reviewCommentStatusEnum().notNull().default("publishing"),
    /**
     * Which provider identity opened this ledger row.
     *
     * `workspace` is the shared connection (the GitHub App, or the PAT/OAuth
     * that connected the repository). `reviewer` is the reviewer's own
     * stored credential. Edit and delete have to reuse that same identity.
     */
    publishedAs: varchar({ length: 24 }).notNull().default("workspace"),
    providerExternalId: text(),
    /**
     * The provider's identifier for this comment on its own.
     *
     * `providerExternalId` names the conversation a publication opened, which
     * is a discussion on GitLab and a thread on Azure DevOps rather than the
     * comment inside it. A reply opens no conversation, so this is what says
     * which reviewer wrote one, and what refuses another reviewer's edit.
     */
    providerCommentExternalId: text(),
    publicationLeaseToken: uuid(),
    error: text(),
    publishedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("review_comment_ai_finding_idx").on(
      t.aiJobId,
      t.aiFindingIndex,
    ),
    // Every edit and delete asks who published one provider comment before
    // it touches it, by pull request, and deleting a pull request finds its
    // comments through the leading column.
    index("review_comment_pull_request_comment_idx").on(
      t.pullRequestId,
      t.providerCommentExternalId,
    ),
    // A unit's discussion lists its comments in order, and collecting a
    // version clears the comments written on it.
    index("review_comment_unit_version_idx").on(t.unitVersionId, t.createdAt),
    foreignKey({
      columns: [t.unitVersionId],
      foreignColumns: [reviewUnitVersions.id],
      name: "review_comment_unit_version_fk",
    }).onDelete("set null"),
    foreignKey({
      columns: [t.pullRequestId],
      foreignColumns: [pullRequests.id],
      name: "review_comment_pull_request_fk",
    }).onDelete("cascade"),
  ],
);

export const reviewWaits = createTable(
  "review_wait",
  {
    id: uuid().primaryKey().defaultRandom(),
    /**
     * The review subject the wait belongs to. With `stableKey` and
     * `contentHash` it names the code being waited on in any snapshot of that
     * subject, so the wait ends once that code changes. Every wait has this
     * review key (`review_wait_review_key_check`).
     */
    pullRequestId: uuid(),
    stableKey: text(),
    contentHash: varchar({ length: 64 }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    providerThreadIds: jsonb()
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    observedCommentIds: jsonb()
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    waitingSince: timestamp({ withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("review_wait_user_date_idx").on(t.userId, t.waitingSince),
    // A reviewer's wait on a unit is found by the code it names, a reviewer
    // waits on any code at most once, and deleting a pull request finds its
    // waits through the leading column.
    uniqueIndex("review_wait_review_key_unique_idx").on(
      t.pullRequestId,
      t.userId,
      t.stableKey,
      t.contentHash,
    ),
    foreignKey({
      columns: [t.pullRequestId],
      foreignColumns: [pullRequests.id],
      name: "review_wait_pull_request_fk",
    }).onDelete("cascade"),
    check(
      "review_wait_review_key_check",
      sql`${t.pullRequestId} is not null and ${t.stableKey} is not null and ${t.contentHash} is not null`,
    ),
  ],
);

export const aiUsage = createTable(
  "ai_usage",
  {
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    day: timestamp({ withTimezone: true }).notNull(),
    requests: integer().notNull().default(0),
    inputTokens: integer().notNull().default(0),
    outputTokens: integer().notNull().default(0),
    reservedInputTokens: integer().notNull().default(0),
    reservedOutputTokens: integer().notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId, t.day] })],
);

export const reviewSessions = createTable(
  "review_session",
  {
    id: uuid().primaryKey().defaultRandom(),
    pullRequestId: uuid()
      .notNull()
      .references(() => pullRequests.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    snapshotId: uuid()
      .notNull()
      .references(() => reviewSnapshots.id, { onDelete: "cascade" }),
    startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp({ withTimezone: true }),
    reviewedUnits: integer().notNull().default(0),
    experienceAwarded: integer().notNull().default(0),
  },
  (t) => [
    index("review_session_active_idx").on(
      t.pullRequestId,
      t.snapshotId,
      t.userId,
      t.completedAt,
    ),
    // Deleting a snapshot cascades to its sessions by snapshot alone.
    index("review_session_snapshot_idx").on(t.snapshotId),
  ],
);

/** Where and when a reviewer receives the summary of their inbox. */
export const reviewDigests = createTable(
  "review_digest",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: "cascade" }),
    // The address itself lets anyone who knows it post, so it is sealed and
    // only its host is kept readable.
    encryptedWebhookUrl: text().notNull(),
    webhookHost: varchar({ length: 255 }).notNull(),
    enabled: boolean().notNull().default(true),
    // The hour of the day in the reviewer's own time zone.
    hour: integer().notNull(),
    timeZone: varchar({ length: 64 }).notNull(),
    // The reviewer's local date of the last scheduled run, sent or not.
    lastRunOn: date({ mode: "string" }),
    lastSentAt: timestamp({ withTimezone: true }),
    lastError: varchar({ length: 300 }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("review_digest_workspace_idx").on(t.workspaceId),
    check("review_digest_hour_check", sql`${t.hour} between 0 and 23`),
  ],
);

export const rateLimits = createTable("rate_limit", {
  key: varchar({ length: 255 }).primaryKey(),
  count: integer().notNull().default(0),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
});

export const pullRequestRelations = relations(
  pullRequests,
  ({ one, many }) => ({
    repository: one(repositories, {
      fields: [pullRequests.repositoryId],
      references: [repositories.id],
    }),
    snapshots: many(reviewSnapshots),
  }),
);
export const workspaceMemberRelations = relations(
  workspaceMembers,
  ({ one }) => ({
    workspace: one(workspaces, {
      fields: [workspaceMembers.workspaceId],
      references: [workspaces.id],
    }),
    user: one(users, {
      fields: [workspaceMembers.userId],
      references: [users.id],
    }),
  }),
);
export const userProviderCredentialRelations = relations(
  userProviderCredentials,
  ({ one }) => ({
    user: one(users, {
      fields: [userProviderCredentials.userId],
      references: [users.id],
    }),
    connection: one(providerConnections, {
      fields: [userProviderCredentials.connectionId],
      references: [providerConnections.id],
    }),
  }),
);
export const snapshotRelations = relations(
  reviewSnapshots,
  ({ one, many }) => ({
    pullRequest: one(pullRequests, {
      fields: [reviewSnapshots.pullRequestId],
      references: [pullRequests.id],
    }),
    conceptLayouts: many(reviewConceptLayouts),
  }),
);
export const conceptLayoutRelations = relations(
  reviewConceptLayouts,
  ({ one, many }) => ({
    snapshot: one(reviewSnapshots, {
      fields: [reviewConceptLayouts.snapshotId],
      references: [reviewSnapshots.id],
    }),
    user: one(users, {
      fields: [reviewConceptLayouts.userId],
      references: [users.id],
    }),
    concepts: many(reviewConcepts),
  }),
);

export const conceptRelations = relations(reviewConcepts, ({ one, many }) => ({
  layout: one(reviewConceptLayouts, {
    fields: [reviewConcepts.layoutId],
    references: [reviewConceptLayouts.id],
  }),
  dependencies: many(reviewConceptDependencies, {
    relationName: "concept_dependencies",
  }),
  dependents: many(reviewConceptDependencies, {
    relationName: "concept_dependents",
  }),
}));

export const conceptDependencyRelations = relations(
  reviewConceptDependencies,
  ({ one }) => ({
    concept: one(reviewConcepts, {
      fields: [reviewConceptDependencies.conceptId],
      references: [reviewConcepts.id],
      relationName: "concept_dependencies",
    }),
    dependency: one(reviewConcepts, {
      fields: [reviewConceptDependencies.dependencyId],
      references: [reviewConcepts.id],
      relationName: "concept_dependents",
    }),
  }),
);

/** Creates a SQL expression used to atomically increment a numeric column. */
export const increment = (value: number) => sql`${value}`;

/** Human-curated evaluation collections, isolated to their owning workspace. */
export const evalDatasets = createTable(
  "eval_dataset",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: varchar({ length: 120 }).notNull(),
    description: text().notNull().default(""),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("eval_dataset_workspace_idx").on(t.workspaceId)],
);

/** Frozen source and human annotations survive deletion of the original review. */
export const evalCases = createTable(
  "eval_case",
  {
    id: uuid().primaryKey().defaultRandom(),
    datasetId: uuid()
      .notNull()
      .references(() => evalDatasets.id, { onDelete: "cascade" }),
    encryptedContent: text().notNull(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("eval_case_dataset_idx").on(t.datasetId)],
);

/** Immutable experiment inputs; lifecycle fields never change the captured data. */
export const evalRuns = createTable(
  "eval_run",
  {
    id: uuid().primaryKey().defaultRandom(),
    datasetId: uuid()
      .notNull()
      .references(() => evalDatasets.id, { onDelete: "cascade" }),
    name: varchar({ length: 120 }).notNull(),
    encryptedSnapshot: text().notNull(),
    // Plain copies of non-sensitive snapshot fields, so run lists can show and
    // filter them without decrypting every snapshot.
    mode: varchar({ length: 24 }),
    split: varchar({ length: 24 }),
    caseCount: integer(),
    status: varchar({ length: 24 }).notNull().default("running"),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp({ withTimezone: true }),
  },
  (t) => [index("eval_run_dataset_idx").on(t.datasetId)],
);

/** One independently persisted result per captured case, including failures. */
export const evalResults = createTable(
  "eval_result",
  {
    id: uuid().primaryKey().defaultRandom(),
    runId: uuid()
      .notNull()
      .references(() => evalRuns.id, { onDelete: "cascade" }),
    caseId: uuid().notNull(),
    encryptedOutput: text().notNull(),
  },
  (t) => [uniqueIndex("eval_result_run_case_idx").on(t.runId, t.caseId)],
);
