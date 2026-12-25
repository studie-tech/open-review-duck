import type { ProviderMergeBlockedFix } from "~/lib/provider-merge-gate";
import type { PullRequestLabel } from "~/lib/pull-request-labels";
import type { ScanReport } from "~/lib/scan-result";
import type { SourceFile } from "~/server/analysis/types";

export type ProviderName = "github" | "gitlab" | "azure_devops" | "bitbucket";

export interface RepositoryIdentity {
  externalId: string;
  owner: string;
  name: string;
  defaultBranch: string;
  webUrl: string;
  isPrivate: boolean;
}

export interface RepositoryBranch {
  name: string;
  sha: string;
  webUrl: string;
  isDefault: boolean;
}

export interface PullRequestSummary {
  externalId: string;
  number: number;
  title: string;
  description?: string;
  authorLogin: string;
  authorAvatarUrl?: string;
  authorExternalId?: string;
  reviewerExternalIds?: string[];
  assigneeExternalIds?: string[];
  sourceBranch: string;
  targetBranch: string;
  headSha: string;
  baseSha: string;
  state: "open" | "merged" | "closed" | "draft";
  webUrl: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  labels: PullRequestLabel[];
  /** Confirmed branch conflicts; null or absent while unknown or computing. */
  hasMergeConflicts?: boolean | null;
}

export interface PullRequestListOptions {
  /** Includes live conflict status when it requires an additional batch read. */
  includeMergeConflictStatus?: boolean;
  /**
   * Restricts results to pull requests assigned to the connected reviewer.
   *
   * Providers interpret assignment using their native review model: requested
   * reviewer or assignee on GitHub, reviewer on GitLab, and reviewer on Azure.
   */
  reviewerExternalAccountId?: string;
}

export interface ChangedFilesOptions {
  /** Maximum combined UTF-8 bytes retained across current and previous source. */
  maximumSourceBytes?: number;
  /** Reuses only an immutable provider identity; a miss invokes the real loader. */
  loadSource?: (
    identity: string,
    load: () => Promise<string | undefined>,
    validate?: (content: string) => boolean,
  ) => Promise<string | undefined>;
}

/** One exact-revision source returned by a provider's bulk content API. */
export interface RepositoryFileContent {
  path: string;
  content?: string;
  isBinary?: boolean;
}

interface ProviderReviewComment {
  externalId: string;
  body: string;
  author: string;
  authorAvatarUrl?: string;
  /** Set when the provider marks the account as an app or an access token. */
  authorIsBot?: boolean;
  createdAt: string;
  webUrl?: string;
}

/** A general PR comment or submitted review body, with no code-line anchor. */
export interface ProviderPullRequestComment {
  externalId: string;
  kind: "comment" | "review";
  body: string;
  author: string;
  authorAvatarUrl?: string;
  /** Set when the provider marks the account as an app or an access token. */
  authorIsBot?: boolean;
  createdAt: string;
  webUrl?: string;
}

export interface ProviderReviewThread {
  externalId: string;
  path: string;
  line: number;
  side: "left" | "right";
  status: "open" | "resolved" | "unknown";
  webUrl?: string;
  comments: ProviderReviewComment[];
}

type ProviderReviewDecision =
  | "approved"
  | "changes_requested"
  | "waiting"
  | "none";

export type ProviderReviewAction = "approve" | "request_changes" | "clear";

/** Normalized, live provider review state for the connected reviewer. */
export interface ProviderPullRequestReviewState {
  decision: ProviderReviewDecision;
  actorName: string;
  approvedCount: number;
  changesRequestedCount: number;
  requiredApprovals?: number;
  approvalsRemaining?: number;
  canApprove: boolean;
  canRequestChanges: boolean;
  canClear: boolean;
  requestChangesRequiresBody: boolean;
  unavailableReason?: string;
}

export type ProviderCheckState =
  | "queued"
  | "in_progress"
  | "success"
  | "failure"
  | "cancelled"
  | "skipped"
  | "neutral";

export type ProviderCheckSummary = "empty" | "passing" | "failing" | "pending";

/** One CI check, pipeline, or status reported against the reviewed revision. */
export interface ProviderPullRequestCheck {
  id: string;
  name: string;
  state: ProviderCheckState;
  description?: string;
  webUrl?: string;
  required?: boolean;
}

/** A status ReviewDuck reports on a revision, which a provider can require. */
export interface ProviderStatusReport {
  repositoryExternalId: string;
  pullRequestNumber: number;
  headSha: string;
  name: string;
  state: "pending" | "success" | "failure";
  /** One line; GitHub refuses more than 140 characters. */
  description: string;
  /** Where the status links to, when others can reach it. */
  targetUrl?: string;
}

/** Live checks and mergeability for the pull request being reviewed. */
export interface ProviderPullRequestLifecycle {
  checks: ProviderPullRequestCheck[];
  /** True when the credential was refused some CI data, so checks may be incomplete. */
  checksUnavailable?: boolean;
  summary: ProviderCheckSummary;
  pullRequestState: "open" | "draft" | "merged" | "closed";
  headSha: string;
  mergeable: boolean | null;
  canMerge: boolean;
  /** Permission of the connected credential, never inferred from an admin role. */
  mergeBypassPermission?: "allowed" | "denied" | "unknown" | "unsupported";
  /** True only when unmet requirements are the remaining merge block. */
  canBypassMergeRequirements?: boolean;
  mergeBlockedReason?: string;
  /** The branch change that would lift the block, when a commit can. */
  mergeBlockedFix?: ProviderMergeBlockedFix;
  mergeActionLabel: string;
  /** False when the connected credential cannot merge even if the PR is ready. */
  hasMergePermission: boolean;
}

/** Bounds one provider request: how often it is tried and how long each try may take. */
export interface ProviderRequestPolicy {
  /** Total tries for an idempotent request; defaults to three. */
  attempts?: number;
  /** Lifetime of each try; defaults to the provider request timeout. */
  timeoutMilliseconds?: number;
}

/** Options for checking a credential while a person waits for the answer. */
export interface ConnectionIdentityOptions extends ProviderRequestPolicy {
  signal?: AbortSignal;
}

export interface PullRequestProvider {
  readonly name: ProviderName;
  /** Fetches the account identity associated with the configured credential. */
  getConnectionIdentity(options?: ConnectionIdentityOptions): Promise<{
    externalAccountId: string;
    displayName: string;
  }>;
  /** Lists every repository accessible through the provider connection. */
  listRepositories(): Promise<RepositoryIdentity[]>;
  /** Lists repository branches with their immutable current revisions. */
  listBranches(repositoryExternalId: string): Promise<RepositoryBranch[]>;
  /** Resolves one exact branch without accepting tags or arbitrary refs. */
  getBranch(
    repositoryExternalId: string,
    branch: string,
    signal?: AbortSignal,
  ): Promise<RepositoryBranch>;
  /** Ensures provider events for this repository reach the signed SaaS endpoint. */
  ensureRepositoryWebhook(input: {
    repositoryExternalId: string;
    callbackUrl: string;
    secret: string;
  }): Promise<string[]>;
  /** Removes provider events previously registered for this application. */
  removeRepositoryWebhook(input: {
    repositoryExternalId: string;
    callbackUrl: string;
    remoteHookIds: string[];
  }): Promise<void>;
  /** Lists open pull requests for a provider repository. */
  listOpenPullRequests(
    repositoryExternalId: string,
    options?: PullRequestListOptions,
  ): Promise<PullRequestSummary[]>;
  /** Fetches normalized metadata for one pull request. */
  getPullRequest(
    repositoryExternalId: string,
    number: number,
  ): Promise<PullRequestSummary>;
  /** Fetches the current authenticated reviewer's live provider decision. */
  getPullRequestReviewState(
    repositoryExternalId: string,
    number: number,
  ): Promise<ProviderPullRequestReviewState>;
  /** Submits an exact-revision review decision through the provider. */
  setPullRequestReviewDecision(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    headSha: string;
    action: ProviderReviewAction;
    body?: string;
  }): Promise<void>;
  /** Fetches live CI checks and mergeability for the reviewed pull request. */
  getPullRequestLifecycle(
    repositoryExternalId: string,
    number: number,
  ): Promise<ProviderPullRequestLifecycle>;
  /**
   * Publishes a draft for collaboration without merging or approving a revision.
   * Callers preflight freshness; provider draft transitions do not offer an
   * atomic expected-SHA guard (unlike merge operations).
   */
  markPullRequestReadyForReview(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
  }): Promise<void>;
  /** Merges or completes the pull request at the reviewed revision. */
  mergePullRequest(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    headSha: string;
    bypassRequirements?: boolean;
    bypassReason?: string;
  }): Promise<void>;
  /**
   * Brings the pull request branch up to date with its target, refusing when
   * the branch no longer points at the reviewed revision. Only providers whose
   * merge gate reports a branch that must be updated implement this.
   */
  updatePullRequestBranch?(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    headSha: string;
  }): Promise<void>;
  /** Fetches the changed source files required for static analysis. */
  getChangedFiles(
    repositoryExternalId: string,
    number: number,
    options?: ChangedFilesOptions,
  ): Promise<SourceFile[]>;
  /**
   * Resolves the diff base from immutable PR revisions when baseSha is a target tip.
   * Providers that already expose the merge base as baseSha can omit this method.
   */
  getPullRequestDiffBase?(
    repositoryExternalId: string,
    baseSha: string,
    headSha: string,
  ): Promise<string>;
  /** Lists regular files in an immutable repository revision. */
  listRepositoryFiles(
    repositoryExternalId: string,
    ref: string,
  ): Promise<string[]>;
  /** Reads file byte sizes at an immutable revision without downloading content. */
  getRepositoryFileSizes?(
    repositoryExternalId: string,
    ref: string,
  ): Promise<Map<string, number>>;
  /** Fetches file content at a provider revision within the requested limit. */
  getFileContent(
    repositoryExternalId: string,
    path: string,
    ref: string,
    maximumBytes?: number,
  ): Promise<string | undefined>;
  /** Fetches raw file bytes at a provider revision within the requested limit. */
  getFileBytes(
    repositoryExternalId: string,
    path: string,
    ref: string,
    maximumBytes?: number,
  ): Promise<Uint8Array | undefined>;
  /**
   * Fetches several exact-revision sources in one provider operation.
   *
   * Providers without a safe bulk API can omit this and use the single-file
   * fallback above.
   */
  getFileContents?(
    repositoryExternalId: string,
    paths: readonly string[],
    ref: string,
    maximumBytes?: number,
  ): Promise<RepositoryFileContent[]>;
  /**
   * Finds files that may contain every one of the given names.
   *
   * A provider searches the revision it has indexed, which can be behind
   * `ref`, and may match text a caller does not mean. Every path has to be
   * checked against its content at `ref`. `complete` is false when the
   * provider held results back. A provider without code search omits this.
   */
  searchCode?(input: {
    repositoryExternalId: string;
    names: readonly [string, ...string[]];
    ref: string;
  }): Promise<{ complete: boolean; paths: string[] }>;
  /** Lists and normalizes inline review conversations from the provider. */
  listInlineCommentThreads(
    repositoryExternalId: string,
    pullRequestNumber: number,
  ): Promise<ProviderReviewThread[]>;
  /** Lists general PR conversation comments separately from resolvable code threads. */
  listPullRequestComments?(
    repositoryExternalId: string,
    pullRequestNumber: number,
  ): Promise<ProviderPullRequestComment[]>;
  /** Posts a general comment on the pull request, outside any line of code. */
  createPullRequestComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    body: string;
  }): Promise<{ externalId: string }>;
  /**
   * Reports a status on one revision of the pull request, replacing the one
   * reported under the same name before.
   */
  reportStatus(input: ProviderStatusReport): Promise<void>;
  /**
   * Lists what the finished CI jobs of a revision marked on its lines, one
   * report per job. A provider whose CI marks no lines omits this.
   */
  listCheckAnnotations?(
    repositoryExternalId: string,
    headSha: string,
  ): Promise<ScanReport[]>;
  /** Rewrites a comment `createPullRequestComment` posted. */
  editPullRequestComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    commentExternalId: string;
    body: string;
  }): Promise<void>;
  /** Uploads an image into the provider so comments retain its access rules. */
  uploadCommentImage?(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    file: File;
  }): Promise<string>;
  /**
   * Publishes an inline review comment to the code provider.
   *
   * `endLine` is the last line of a comment about several lines. A provider
   * that attaches comments to a single line uses `line` and ignores it.
   */
  publishInlineComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    headSha: string;
    path: string;
    line: number;
    endLine?: number;
    side: "left" | "right";
    body: string;
    idempotencyKey: string;
  }): Promise<{ externalId: string }>;
  /** Publishes a reply inside an existing provider review thread. */
  replyToInlineThread(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    threadExternalId: string;
    parentCommentExternalId: string;
    body: string;
  }): Promise<{ externalId: string }>;
  /** Marks a provider review conversation resolved or open again. */
  setInlineThreadResolution(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    threadExternalId: string;
    resolved: boolean;
  }): Promise<void>;
  /** Rewrites the body of one comment the reviewer authored. */
  editInlineComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    threadExternalId: string;
    commentExternalId: string;
    body: string;
  }): Promise<void>;
  /**
   * Removes one comment from a provider review conversation.
   *
   * Deleting every comment of a conversation is how each provider deletes the
   * conversation itself, so callers order the removals rather than asking for
   * a separate thread delete that no provider offers.
   */
  deleteInlineComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    threadExternalId: string;
    commentExternalId: string;
  }): Promise<void>;
  /**
   * Lists commits in one pull request that touched a file, oldest-commit
   * metadata first, each with that commit's unified diff for the file.
   */
  listPullRequestFileCommits(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    path: string;
    headSha: string;
  }): Promise<ProviderFileCommitList>;
}

/** One commit's patch for a single file inside a pull request. */
export interface ProviderFileCommit {
  sha: string;
  author: string;
  authoredAt: string;
  message: string;
  url?: string;
  patch: string | null;
  merge: boolean;
}

/** File commits for a pull request, flagged when the line map was cut short. */
export interface ProviderFileCommitList {
  commits: ProviderFileCommit[];
  truncated: boolean;
}

export class ProviderError extends Error {
  /** Creates a provider error with provider and HTTP status context. */
  constructor(
    public readonly provider: ProviderName,
    message: string,
    public readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProviderError";
  }
}
