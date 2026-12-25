import { mapWithLimit } from "~/lib/concurrency";
import {
  oldestFirstByParent,
  pullRequestFileCommitShas,
} from "~/lib/line-commit-history";
import { buildProviderLifecycle } from "~/lib/provider-lifecycle";
import {
  applyCheckRequiredFlags,
  type GitHubReviewDecision,
  githubMergeGate,
} from "~/lib/provider-merge-gate";
import { githubViewerCanMerge } from "~/lib/provider-permission-recovery";
import { providerAccountIds } from "~/lib/pull-request-involvement";
import { normalizePullRequestLabels } from "~/lib/pull-request-labels";
import {
  type ScanLevel,
  type ScanResult,
  shortened,
  webAddress,
} from "~/lib/scan-result";
import { providerConnectionErrorMessage } from "./connection-error";
import {
  optionalProviderFetch,
  permissionAwareProviderFetch,
  providerBytes,
  providerFetch,
  providerResponse,
  providerText,
  providerVoid,
} from "./http";
import { collectProviderSourceFiles, loadChangedSource } from "./source-budget";
import {
  type ChangedFilesOptions,
  type ConnectionIdentityOptions,
  type ProviderCheckState,
  ProviderError,
  type ProviderFileCommit,
  type ProviderPullRequestCheck,
  type ProviderPullRequestComment,
  type ProviderPullRequestLifecycle,
  type ProviderPullRequestReviewState,
  type ProviderReviewAction,
  type ProviderStatusReport,
  type PullRequestListOptions,
  type PullRequestProvider,
  type PullRequestSummary,
  type RepositoryBranch,
  type RepositoryFileContent,
  type RepositoryIdentity,
} from "./types";

interface GitHubRepository {
  id: number;
  node_id?: string;
  name: string;
  full_name: string;
  private: boolean;
  html_url: string;
  default_branch: string;
  allow_merge_commit?: boolean;
  allow_squash_merge?: boolean;
  allow_rebase_merge?: boolean;
  permissions?: {
    admin?: boolean;
    maintain?: boolean;
    push?: boolean;
    triage?: boolean;
    pull?: boolean;
  };
}
interface GitHubUser {
  id: number;
  login: string;
  name: string | null;
}
interface GitHubInstallation {
  id: number;
  account: { id: number; login?: string; name?: string };
}
interface GitHubPull {
  id: number;
  node_id?: string;
  number: number;
  title: string;
  body: string | null;
  draft?: boolean;
  state: "open" | "closed";
  merged_at?: string | null;
  html_url: string;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  user: { id: number; login: string; avatar_url: string };
  requested_reviewers?: Array<{ id: number; login: string }>;
  assignees?: Array<{ id: number; login: string }>;
  labels?: Array<{
    name: string;
    color?: string | null;
    description?: string | null;
  }>;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
  mergeable?: boolean | null;
  mergeable_state?: string;
  rebaseable?: boolean | null;
}
interface GitHubReview {
  id: number;
  body?: string | null;
  html_url?: string;
  state:
    | "APPROVED"
    | "CHANGES_REQUESTED"
    | "COMMENTED"
    | "DISMISSED"
    | "PENDING";
  submitted_at?: string;
  user: GitHubCommentAuthor & { id: number };
}
interface GitHubCommentAuthor {
  login: string;
  avatar_url?: string;
  type?: string;
}
interface GitHubIssueComment {
  id: number;
  body: string | null;
  created_at: string;
  html_url: string;
  user: GitHubCommentAuthor | null;
}
interface GitHubFile {
  filename: string;
  status: string;
  previous_filename?: string;
  sha?: string;
  patch?: string;
}
interface GitHubListedCommit {
  sha: string;
  html_url?: string;
  commit: {
    message: string;
    author: { name?: string | null; date?: string | null } | null;
  };
  author: { login?: string | null } | null;
  parents?: Array<{ sha: string }>;
}
interface GitHubCommitDetail {
  files?: GitHubFile[];
}
interface GitHubTree {
  truncated: boolean;
  tree: Array<{
    path: string;
    type: "blob" | "tree" | "commit";
    size?: number;
  }>;
}
interface GitHubBlob {
  byteSize: number;
  isBinary: boolean | null;
  isTruncated: boolean;
  text: string | null;
}
interface GitHubRepositoryFilesResponse {
  data?: {
    repository?: Record<string, GitHubBlob | null> | null;
  };
  errors?: { message: string }[];
}
interface GitHubBranch {
  name: string;
  commit: { sha: string };
}
interface GitHubReviewComment {
  id: number;
  body: string;
  path: string;
  line: number | null;
  original_line?: number | null;
  side?: "LEFT" | "RIGHT";
  in_reply_to_id?: number;
  created_at: string;
  html_url: string;
  user: GitHubCommentAuthor;
}
/** Marks what an app wrote; a person's comment carries no marker. */
function botAuthor(user: GitHubCommentAuthor | null) {
  return user?.type === "Bot" ? { authorIsBot: true } : {};
}
interface GitHubReviewThreadsConnection {
  nodes: {
    id: string;
    comments: {
      nodes: {
        fullDatabaseId: number | string | null;
        replyTo: { fullDatabaseId: number | string | null } | null;
      }[];
    };
    isResolved: boolean;
  }[];
  pageInfo: {
    endCursor: string | null;
    hasNextPage: boolean;
  };
}

interface GitHubCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string | null;
  output?: { title?: string | null; annotations_count?: number };
}
interface GitHubCheckAnnotation {
  path: string;
  start_line: number;
  annotation_level: string | null;
  title: string | null;
  message: string | null;
}
interface GitHubCheckRuns {
  check_runs: GitHubCheckRun[];
}
interface GitHubCommitStatus {
  id: number;
  context: string;
  state: string;
  description?: string | null;
  target_url?: string | null;
}
interface GitHubCombinedStatus {
  statuses: GitHubCommitStatus[];
}
interface GitHubResolveThreadResponse {
  data?: {
    resolveReviewThread?: { thread: { isResolved: boolean } | null } | null;
    unresolveReviewThread?: { thread: { isResolved: boolean } | null } | null;
  };
  errors?: { message: string }[];
}
interface GitHubReviewThreadsResponse {
  data?: {
    node?: {
      pullRequest?: {
        reviewThreads: GitHubReviewThreadsConnection;
      } | null;
    } | null;
  };
  errors?: { message: string }[];
}
interface GitHubStatusCheckNode {
  __typename?: string;
  databaseId?: number | null;
  name?: string;
  context?: string;
  isRequired?: boolean;
}
interface GitHubMergeGateResponse {
  data?: {
    repository?: {
      pullRequest?: {
        headRefOid?: string;
        baseRefOid?: string;
        mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
        mergeStateStatus?: string;
        viewerCanMergeAsAdmin?: boolean;
        reviewDecision?: GitHubReviewDecision | null;
        statusCheckRollup?: {
          contexts?: { nodes?: Array<GitHubStatusCheckNode | null> };
        } | null;
      } | null;
    } | null;
  };
  errors?: { message: string }[];
}
const MAX_PROVIDER_PAGES = 100;
const MAX_PROVIDER_ITEMS = 20_000;
const GITHUB_GRAPHQL_BATCH_MAXIMUM_FILES = 50;
const GITHUB_GRAPHQL_BATCH_MAXIMUM_BYTES = 6_000_000;
/** Check runs of one commit whose annotations are read. */
const ANNOTATED_CHECK_RUNS = 20;
const ANNOTATION_LENGTH = 1_000;

/** Reads the levels GitHub gives annotations on the scale of scan results. */
const annotationLevels: Readonly<Record<string, ScanLevel>> = {
  failure: "error",
  warning: "warning",
  notice: "note",
};

export class GitHubProvider implements PullRequestProvider {
  readonly name = "github" as const;
  private readonly headers: HeadersInit;
  private readonly repositories = new Map<string, Promise<GitHubRepository>>();
  private readonly pullRequestDetails = new Map<string, Promise<GitHubPull>>();
  private readonly repositoryFileSizes = new Map<string, Map<string, number>>();
  /** Initializes an authenticated provider client. */
  constructor(
    token: string,
    private readonly apiUrl = "https://api.github.com",
    private readonly installation = false,
    private readonly installationContents?: "read" | "write",
  ) {
    this.headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  /** Uses the native user-attachment endpoint also used by GitHub CLI. */
  async uploadCommentImage(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    file: File;
  }) {
    const blocker = githubCommentImageUploadBlocker({
      apiUrl: this.apiUrl,
      installation: this.installation,
    });
    if (blocker) throw new ProviderError(this.name, blocker);
    const url = new URL("https://uploads.github.com/user-attachments/assets");
    url.searchParams.set("name", input.file.name);
    url.searchParams.set("content_type", input.file.type);
    url.searchParams.set("repository_id", input.repositoryExternalId);
    const attachment = await providerFetch<{ url: string }>(
      this.name,
      url.href,
      {
        method: "POST",
        headers: {
          ...this.headers,
          "Content-Type": "application/octet-stream",
        },
        body: new Uint8Array(await input.file.arrayBuffer()),
      },
    );
    return attachment.url;
  }

  /** Fetches the account identity associated with a provider token. */
  async getConnectionIdentity(options: ConnectionIdentityOptions = {}) {
    const { signal, ...policy } = options;
    if (this.installation) {
      const installation = await providerFetch<GitHubInstallation>(
        this.name,
        `${this.apiUrl}/installation`,
        { headers: this.headers, signal },
        policy,
      );
      return {
        externalAccountId: String(installation.account.id),
        displayName:
          installation.account.name ??
          installation.account.login ??
          `GitHub installation ${installation.id}`,
      };
    }
    const user = await providerFetch<GitHubUser>(
      this.name,
      `${this.apiUrl}/user`,
      { headers: this.headers, signal },
      policy,
    );
    return {
      externalAccountId: String(user.id),
      displayName: user.name ?? user.login,
    };
  }

  /** Lists every repository accessible through the provider connection. */
  async listRepositories(): Promise<RepositoryIdentity[]> {
    const repos = await this.getAllPages<GitHubRepository>(
      this.installation
        ? `${this.apiUrl}/installation/repositories?per_page=100`
        : `${this.apiUrl}/user/repos?affiliation=owner%2Ccollaborator%2Corganization_member&sort=updated&direction=desc&per_page=100`,
    );
    return repos.map((repo) => ({
      externalId: String(repo.id),
      owner: repo.full_name.split("/", 1)[0] ?? repo.name,
      name: repo.name,
      defaultBranch: repo.default_branch,
      webUrl: repo.html_url,
      isPrivate: repo.private,
    }));
  }
  /** Lists every branch visible through the configured GitHub credential. */
  async listBranches(
    repositoryExternalId: string,
  ): Promise<RepositoryBranch[]> {
    const [repository, branches] = await Promise.all([
      this.repository(repositoryExternalId),
      this.getAllPages<GitHubBranch>(
        `${this.apiUrl}/repositories/${repositoryExternalId}/branches?per_page=100`,
      ),
    ]);
    return branches.map((branch) => ({
      name: branch.name,
      sha: branch.commit.sha,
      webUrl: `${repository.html_url}/tree/${branch.name
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`,
      isDefault: branch.name === repository.default_branch,
    }));
  }

  /** Resolves one GitHub branch and rejects arbitrary refs. */
  async getBranch(
    repositoryExternalId: string,
    branch: string,
    signal?: AbortSignal,
  ): Promise<RepositoryBranch> {
    const [repository, resolved] = await Promise.all([
      this.repository(repositoryExternalId, signal),
      providerFetch<GitHubBranch>(
        this.name,
        `${this.apiUrl}/repositories/${repositoryExternalId}/branches/${encodeURIComponent(branch)}`,
        { headers: this.headers, signal },
      ),
    ]);
    return {
      name: resolved.name,
      sha: resolved.commit.sha,
      webUrl: `${repository.html_url}/tree/${resolved.name
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`,
      isDefault: resolved.name === repository.default_branch,
    };
  }
  /**
   * Confirms the GitHub App webhook model.
   *
   * GitHub App webhooks are configured once on the App and automatically cover
   * repositories selected by each installation; creating repository hooks would
   * require broader repository administration permission.
   */
  async ensureRepositoryWebhook(): Promise<string[]> {
    return [];
  }
  /** GitHub App installation removal automatically stops repository delivery. */
  async removeRepositoryWebhook(): Promise<void> {
    if (!this.installation) return;
  }

  /** Lists open pull requests for a provider repository. */
  async listOpenPullRequests(
    repositoryExternalId: string,
    options: PullRequestListOptions = {},
  ) {
    const pulls = await this.getAllPages<GitHubPull>(
      `${this.apiUrl}/repositories/${repositoryExternalId}/pulls?state=open&per_page=100`,
    );
    const reviewerId = options.reviewerExternalAccountId;
    const conflicts = options.includeMergeConflictStatus
      ? await this.pullRequestMergeConflicts(pulls)
      : new Map<string, boolean | null>();
    return pulls
      .filter(
        (pull) =>
          !reviewerId ||
          pull.requested_reviewers?.some(
            (reviewer) => String(reviewer.id) === reviewerId,
          ) ||
          pull.assignees?.some(
            (assignee) => String(assignee.id) === reviewerId,
          ),
      )
      .map((pull) => ({
        ...this.normalizePullRequest(pull),
        ...(options.includeMergeConflictStatus && {
          hasMergeConflicts: conflicts.get(pull.node_id ?? "") ?? null,
        }),
      }));
  }

  /** Reads conflict status in batches, without fetching each PR's CI or diff. */
  private async pullRequestMergeConflicts(pulls: GitHubPull[]) {
    const conflicts = new Map<string, boolean | null>();
    const byId = new Map(pulls.map((pull) => [pull.node_id, pull]));
    const ids = pulls.flatMap((pull) => (pull.node_id ? [pull.node_id] : []));
    for (let offset = 0; offset < ids.length; offset += 100) {
      try {
        const response = await providerFetch<{
          data?: {
            nodes?: Array<{
              id: string;
              headRefOid: string;
              baseRefOid: string;
              mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
            } | null>;
          };
        }>(this.name, this.graphqlUrl(), {
          method: "POST",
          headers: { ...this.headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            query:
              "query PullRequestMergeConflicts($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequest { id headRefOid baseRefOid mergeable } } }",
            variables: { ids: ids.slice(offset, offset + 100) },
          }),
        });
        for (const node of response.data?.nodes ?? []) {
          if (!node) continue;
          const pull = byId.get(node.id);
          if (
            pull?.head.sha !== node.headRefOid ||
            pull.base.sha !== node.baseRefOid
          )
            continue;
          conflicts.set(
            node.id,
            node.mergeable === "CONFLICTING"
              ? true
              : node.mergeable === "MERGEABLE"
                ? false
                : null,
          );
        }
      } catch (cause) {
        // Listing PRs still works if GraphQL is unavailable for this account.
        console.warn("GitHub merge-conflict lookup failed", {
          batchOffset: offset,
          message: providerConnectionErrorMessage(this.name, cause),
        });
      }
    }
    return conflicts;
  }

  /** Fetches normalized metadata for one pull request. */
  async getPullRequest(
    repositoryExternalId: string,
    number: number,
  ): Promise<PullRequestSummary> {
    const pull = await this.pullRequestDetail(repositoryExternalId, number);
    return this.normalizePullRequest(pull);
  }

  /** Normalizes both list and detail responses without an N+1 detail fetch. */
  private normalizePullRequest(pull: GitHubPull): PullRequestSummary {
    return {
      externalId: String(pull.id),
      number: pull.number,
      title: pull.title,
      description: pull.body ?? undefined,
      authorLogin: pull.user.login,
      authorAvatarUrl: pull.user.avatar_url,
      authorExternalId: pull.user.id == null ? undefined : String(pull.user.id),
      reviewerExternalIds: providerAccountIds(pull.requested_reviewers),
      assigneeExternalIds: providerAccountIds(pull.assignees),
      sourceBranch: pull.head.ref,
      targetBranch: pull.base.ref,
      headSha: pull.head.sha,
      baseSha: pull.base.sha,
      state: pull.merged_at ? "merged" : pull.draft ? "draft" : pull.state,
      webUrl: pull.html_url,
      additions: pull.additions ?? 0,
      deletions: pull.deletions ?? 0,
      changedFiles: pull.changed_files ?? 0,
      labels: normalizePullRequestLabels(pull.labels),
    };
  }

  /** Fetches the latest effective review decision for each GitHub reviewer. */
  async getPullRequestReviewState(
    repositoryExternalId: string,
    number: number,
  ): Promise<ProviderPullRequestReviewState> {
    const [reviews, pull, identity] = await Promise.all([
      this.getAllPages<GitHubReview>(
        `${this.apiUrl}/repositories/${repositoryExternalId}/pulls/${number}/reviews?per_page=100`,
      ),
      this.pullRequestDetail(repositoryExternalId, number),
      // Installation tokens represent an app, not a GitHub user. Avoid the
      // user-identity lookup that is only needed for personal review actions.
      this.installation ? undefined : this.getConnectionIdentity(),
    ]);
    const latestByUser = new Map<number, GitHubReview["state"]>();
    for (const review of reviews) {
      if (review.state === "APPROVED" || review.state === "CHANGES_REQUESTED") {
        latestByUser.set(review.user.id, review.state);
      } else if (review.state === "DISMISSED") {
        latestByUser.delete(review.user.id);
      }
    }
    const actorId = identity ? Number(identity.externalAccountId) : undefined;
    const actorDecision =
      actorId === undefined ? undefined : latestByUser.get(actorId);
    const selfReview = actorId !== undefined && pull.user.id === actorId;
    const unavailableReason = this.installation
      ? "GitHub App installations can synchronize approval state, but a personal approval must be submitted with your GitHub user identity."
      : selfReview
        ? "GitHub does not allow pull-request authors to approve their own changes."
        : pull.state !== "open"
          ? "This pull request is no longer open for review."
          : undefined;
    return {
      decision:
        actorDecision === "APPROVED"
          ? "approved"
          : actorDecision === "CHANGES_REQUESTED"
            ? "changes_requested"
            : "none",
      actorName: identity?.displayName ?? "connected GitHub App",
      approvedCount: [...latestByUser.values()].filter(
        (state) => state === "APPROVED",
      ).length,
      changesRequestedCount: [...latestByUser.values()].filter(
        (state) => state === "CHANGES_REQUESTED",
      ).length,
      canApprove: !unavailableReason && actorDecision !== "APPROVED",
      canRequestChanges:
        !unavailableReason && actorDecision !== "CHANGES_REQUESTED",
      canClear: false,
      requestChangesRequiresBody: true,
      unavailableReason,
    };
  }

  /** Submits a GitHub approval or request-changes review at one exact commit. */
  async setPullRequestReviewDecision(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    headSha: string;
    action: ProviderReviewAction;
    body?: string;
  }) {
    if (this.installation) {
      throw new Error(
        "GitHub App installations cannot submit a personal review decision",
      );
    }
    if (input.action === "clear") {
      throw new Error("GitHub does not support withdrawing a submitted review");
    }
    const body = input.body?.trim();
    if (input.action === "request_changes" && !body) {
      throw new Error("GitHub requires a reason when requesting changes");
    }
    await providerFetch<GitHubReview>(
      this.name,
      `${this.apiUrl}/repositories/${input.repositoryExternalId}/pulls/${input.pullRequestNumber}/reviews`,
      {
        method: "POST",
        headers: {
          ...this.headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          commit_id: input.headSha,
          event: input.action === "approve" ? "APPROVE" : "REQUEST_CHANGES",
          ...(body ? { body } : {}),
        }),
      },
    );
  }

  /** Fetches GitHub check runs, commit statuses, and mergeability. */
  async getPullRequestLifecycle(
    repositoryExternalId: string,
    number: number,
  ): Promise<ProviderPullRequestLifecycle> {
    const pull = await this.pullRequestDetail(repositoryExternalId, number);
    const sha = pull.head.sha;
    const [checkRuns, combined, gate, mergeMethod] = await Promise.all([
      permissionAwareProviderFetch<GitHubCheckRuns>(
        this.name,
        `${this.apiUrl}/repositories/${repositoryExternalId}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`,
        { headers: this.headers },
      ),
      permissionAwareProviderFetch<GitHubCombinedStatus>(
        this.name,
        `${this.apiUrl}/repositories/${repositoryExternalId}/commits/${encodeURIComponent(sha)}/status`,
        { headers: this.headers },
      ),
      this.mergeGateContext(repositoryExternalId, number),
      this.configuredMergeMethod(repositoryExternalId),
    ]);
    const checks = applyCheckRequiredFlags(
      this.normalizeChecks(
        checkRuns.data?.check_runs ?? [],
        combined.data?.statuses ?? [],
      ),
      gate?.requiredByName ?? new Map(),
      gate?.requiredById,
    );
    // REST can still report "unknown" after GraphQL has settled. Only fill
    // missing mergeability from a settled result for these exact branch tips.
    const settledGate =
      gate?.headSha === sha &&
      gate.baseSha === pull.base.sha &&
      gate.mergeable !== null &&
      ["clean", "unstable", "has_hooks", "blocked", "behind", "dirty"].includes(
        gate.mergeableState,
      )
        ? gate
        : undefined;
    const mergeInput = {
      merged: Boolean(pull.merged_at),
      closed: pull.state === "closed",
      draft: pull.draft,
      mergeable: pull.mergeable ?? settledGate?.mergeable ?? null,
      mergeableState:
        !pull.mergeable_state || pull.mergeable_state === "unknown"
          ? settledGate?.mergeableState
          : pull.mergeable_state,
      mergeMethod,
      rebaseable: pull.rebaseable,
      reviewDecision: gate?.reviewDecision,
      checks,
    };
    const merge = githubMergeGate(mergeInput);
    const hasMergePermission =
      await this.repositoryHasMergePermission(repositoryExternalId);
    const mergeBypassPermission =
      typeof gate?.viewerCanMergeAsAdmin === "boolean"
        ? gate.viewerCanMergeAsAdmin
          ? "allowed"
          : "denied"
        : "unknown";
    const canBypassMergeRequirements =
      mergeBypassPermission === "allowed" &&
      hasMergePermission &&
      !merge.canMerge &&
      (mergeInput.mergeableState === "blocked" ||
        mergeInput.mergeableState === "behind") &&
      githubMergeGate({ ...mergeInput, mergeableState: "clean" }).canMerge;
    return buildProviderLifecycle({
      checks,
      ...(checkRuns.forbidden || combined.forbidden
        ? { checksUnavailable: true }
        : {}),
      pullRequestState: pull.merged_at
        ? "merged"
        : pull.draft
          ? "draft"
          : pull.state === "closed"
            ? "closed"
            : "open",
      headSha: sha,
      mergeable: merge.mergeable,
      canMerge: merge.canMerge && hasMergePermission,
      mergeBypassPermission,
      canBypassMergeRequirements,
      mergeBlockedReason: merge.mergeBlockedReason,
      mergeBlockedFix: merge.mergeBlockedFix,
      mergeActionLabel: "Merge",
      hasMergePermission,
    });
  }

  /** Lists the annotations of the check runs that finished on a commit. */
  async listCheckAnnotations(repositoryExternalId: string, headSha: string) {
    const repository = `${this.apiUrl}/repositories/${repositoryExternalId}`;
    const checkRuns = await optionalProviderFetch<GitHubCheckRuns>(
      this.name,
      `${repository}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=100`,
      { headers: this.headers },
    );
    const annotated = (checkRuns?.check_runs ?? [])
      .filter(
        ({ output, status }) =>
          status === "completed" && (output?.annotations_count ?? 0) > 0,
      )
      .slice(0, ANNOTATED_CHECK_RUNS);
    return mapWithLimit(annotated, 4, async ({ html_url, id, name }) => ({
      tool: name,
      category: "",
      results: (
        (await optionalProviderFetch<GitHubCheckAnnotation[]>(
          this.name,
          `${repository}/check-runs/${id}/annotations?per_page=100`,
          { headers: this.headers },
        )) ?? []
      ).flatMap((annotation): ScanResult[] => {
        const message = annotation.message?.trim() || annotation.title?.trim();
        return message
          ? [
              {
                rule: annotation.message?.trim()
                  ? annotation.title?.trim() || null
                  : null,
                level:
                  annotationLevels[annotation.annotation_level ?? ""] ?? "note",
                message: shortened(message, ANNOTATION_LENGTH),
                path: annotation.path,
                line: annotation.start_line,
                helpUrl: webAddress(html_url),
              },
            ]
          : [];
      }),
    }));
  }

  /** Publishes a GitHub draft using its immutable GraphQL node identity. */
  async markPullRequestReadyForReview(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
  }) {
    const pull = await providerFetch<GitHubPull>(
      this.name,
      `${this.apiUrl}/repositories/${input.repositoryExternalId}/pulls/${input.pullRequestNumber}`,
      { headers: this.headers },
    );
    if (!pull.node_id)
      throw new ProviderError(
        this.name,
        "GitHub did not return the pull request identity",
      );
    const response = await providerFetch<{
      data?: {
        markPullRequestReadyForReview?: { pullRequest?: { isDraft: boolean } };
      };
      errors?: Array<{ message: string; type?: string }>;
    }>(this.name, this.graphqlUrl(), {
      method: "POST",
      headers: { ...this.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `mutation ReviewDuckMarkReady($pullRequestId: ID!) {
          markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
            pullRequest { isDraft }
          }
        }`,
        variables: { pullRequestId: pull.node_id },
      }),
    });
    const failure = response.errors?.[0];
    if (failure)
      throw new ProviderError(
        this.name,
        failure.message,
        failure.type === "FORBIDDEN" ? 403 : undefined,
      );
    if (
      response.data?.markPullRequestReadyForReview?.pullRequest?.isDraft !==
      false
    ) {
      throw new ProviderError(
        this.name,
        "GitHub did not mark this pull request ready for review",
      );
    }
  }

  /**
   * Merges the exact reviewed commit. GitHub applies the authenticated actor's
   * bypass rights on this same endpoint; explicit consent and live permission
   * are checked by the caller because REST has no separate bypass flag.
   */
  async mergePullRequest(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    headSha: string;
    bypassRequirements?: boolean;
    bypassReason?: string;
  }) {
    const repository = await this.repository(input.repositoryExternalId);
    const result = await providerFetch<{ merged?: boolean }>(
      this.name,
      `${this.apiUrl}/repositories/${input.repositoryExternalId}/pulls/${input.pullRequestNumber}/merge`,
      {
        method: "PUT",
        headers: {
          ...this.headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sha: input.headSha,
          merge_method: this.mergeMethod(repository),
        }),
      },
    );
    if (result.merged !== true) {
      throw new ProviderError(
        this.name,
        "GitHub did not merge this pull request",
      );
    }
  }

  /**
   * Merges the target into the pull request branch. GitHub accepts the update
   * and writes the new commit asynchronously; `expected_head_sha` makes it
   * refuse with 422 when the branch has moved past the reviewed revision.
   */
  async updatePullRequestBranch(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    headSha: string;
  }) {
    await providerFetch<{ message?: string }>(
      this.name,
      `${this.apiUrl}/repositories/${input.repositoryExternalId}/pulls/${input.pullRequestNumber}/update-branch`,
      {
        method: "PUT",
        headers: { ...this.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ expected_head_sha: input.headSha }),
      },
    );
  }

  /** Resolves the common ancestor without confusing the target tip with the PR base. */
  async getPullRequestDiffBase(
    repositoryExternalId: string,
    baseSha: string,
    headSha: string,
  ): Promise<string> {
    const comparison = await providerFetch<{
      merge_base_commit?: { sha?: string };
    }>(
      this.name,
      `${this.apiUrl}/repositories/${repositoryExternalId}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}?per_page=1`,
      { headers: this.headers },
    );
    const sha = comparison.merge_base_commit?.sha;
    if (!sha) {
      throw new ProviderError(
        this.name,
        "GitHub did not return the PR merge base",
      );
    }
    return sha;
  }

  /** Fetches the changed source files required for static analysis. */
  async getChangedFiles(
    repositoryExternalId: string,
    number: number,
    options?: ChangedFilesOptions,
  ) {
    const [files, pull] = await Promise.all([
      this.getAllPages<GitHubFile>(
        `${this.apiUrl}/repositories/${repositoryExternalId}/pulls/${number}/files?per_page=100`,
      ),
      this.getPullRequest(repositoryExternalId, number),
    ]);
    const diffBaseSha = await this.getPullRequestDiffBase(
      repositoryExternalId,
      pull.baseSha,
      pull.headSha,
    );
    return collectProviderSourceFiles(
      files,
      options?.maximumSourceBytes,
      (file) => {
        const deleted = file.status === "removed";
        const path =
          deleted && file.previous_filename
            ? file.previous_filename
            : file.filename;
        const ref = deleted ? diffBaseSha : pull.headSha;
        return loadChangedSource({
          loadSource: options?.loadSource,
          contentIdentity:
            !deleted && file.sha ? `blob:${file.sha}` : undefined,
          path,
          previousPath: deleted ? undefined : file.previous_filename,
          previousFetchPath: file.previous_filename ?? path,
          ref,
          previousRef: diffBaseSha,
          changeType: this.changeType(file.status),
          needsPrevious: file.status !== "added" && !deleted,
          oversizedHash: file.sha ?? `${ref}:${path}`,
          getFileContent: (contentPath, contentRef) =>
            this.getFileContent(repositoryExternalId, contentPath, contentRef),
        });
      },
    );
  }

  /** Lists regular files from one exact Git commit tree. */
  async listRepositoryFiles(repositoryExternalId: string, ref: string) {
    const tree = await providerFetch<GitHubTree>(
      this.name,
      `${this.apiUrl}/repositories/${repositoryExternalId}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
      { headers: this.headers },
    );
    if (tree.truncated) {
      throw new Error("GitHub repository tree exceeded its API limit");
    }
    const paths = tree.tree
      .filter((entry) => entry.type === "blob")
      .map((entry) => entry.path);
    if (paths.length > MAX_PROVIDER_ITEMS) {
      throw new Error("GitHub repository tree exceeded its item limit");
    }
    this.repositoryFileSizes.set(
      `${repositoryExternalId}:${ref}`,
      new Map(
        tree.tree.flatMap((entry) =>
          entry.type === "blob" && entry.size !== undefined
            ? [[entry.path, entry.size] as const]
            : [],
        ),
      ),
    );
    return paths;
  }

  /** Reads blob sizes, including binaries, without requesting their contents. */
  async getRepositoryFileSizes(repositoryExternalId: string, ref: string) {
    const tree = await providerFetch<GitHubTree>(
      this.name,
      `${this.apiUrl}/repositories/${repositoryExternalId}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
      { headers: this.headers },
    );
    // A truncated tree still has trustworthy sizes for the entries it includes.
    // Missing entries stay unknown rather than requiring a download per file.
    return new Map(
      tree.tree.flatMap((entry) =>
        entry.type === "blob" &&
        entry.size !== undefined &&
        Number.isSafeInteger(entry.size) &&
        entry.size >= 0
          ? [[entry.path, entry.size] as const]
          : [],
      ),
    );
  }

  /** Loads several GitHub blobs per GraphQL query to conserve REST quota. */
  async getFileContents(
    repositoryExternalId: string,
    paths: readonly string[],
    ref: string,
    maximumBytes = 2_000_000,
  ): Promise<RepositoryFileContent[]> {
    if (paths.length === 0) return [];
    const repository = await this.repository(repositoryExternalId);
    const separator = repository.full_name.indexOf("/");
    if (separator <= 0 || separator === repository.full_name.length - 1) {
      throw new ProviderError(
        this.name,
        "GitHub returned an invalid repository name",
      );
    }
    const owner = repository.full_name.slice(0, separator);
    const name = repository.full_name.slice(separator + 1);
    const sizes = this.repositoryFileSizes.get(
      `${repositoryExternalId}:${ref}`,
    );
    const resultByPath = new Map<string, RepositoryFileContent>();
    const eligiblePaths = paths.filter((path) => {
      const size = sizes?.get(path);
      if (size === undefined || size <= maximumBytes) return true;
      resultByPath.set(path, { path });
      return false;
    });
    const batches: string[][] = [];
    let batch: string[] = [];
    let batchBytes = 0;
    for (const path of eligiblePaths) {
      const expectedBytes = Math.min(
        sizes?.get(path) ?? maximumBytes,
        maximumBytes,
      );
      if (
        batch.length > 0 &&
        (batch.length >= GITHUB_GRAPHQL_BATCH_MAXIMUM_FILES ||
          batchBytes + expectedBytes > GITHUB_GRAPHQL_BATCH_MAXIMUM_BYTES)
      ) {
        batches.push(batch);
        batch = [];
        batchBytes = 0;
      }
      batch.push(path);
      batchBytes += expectedBytes;
    }
    if (batch.length > 0) batches.push(batch);

    for (const batchPaths of batches) {
      const variableDeclarations = batchPaths
        .map((_path, index) => `$expression${index}: String!`)
        .join(", ");
      const selections = batchPaths
        .map(
          (_path, index) =>
            `file${index}: object(expression: $expression${index}) { ... on Blob { byteSize isBinary isTruncated text } }`,
        )
        .join("\n");
      const variables = Object.fromEntries([
        ["owner", owner],
        ["name", name],
        ...batchPaths.map(
          (path, index) => [`expression${index}`, `${ref}:${path}`] as const,
        ),
      ]);
      const response = await providerFetch<GitHubRepositoryFilesResponse>(
        this.name,
        this.graphqlUrl(),
        {
          method: "POST",
          headers: {
            ...this.headers,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query: `query RepositoryFiles($owner: String!, $name: String!, ${variableDeclarations}) { repository(owner: $owner, name: $name) { ${selections} } }`,
            variables,
          }),
        },
      );
      if (response.errors?.length) {
        throw new ProviderError(
          this.name,
          response.errors[0]?.message.slice(0, 300) ??
            "GitHub could not load repository files",
        );
      }
      if (!response.data?.repository) {
        throw new ProviderError(
          this.name,
          "GitHub repository was unavailable while loading files",
        );
      }
      const fallbackPaths: string[] = [];
      for (const [index, path] of batchPaths.entries()) {
        const blob = response.data.repository[`file${index}`];
        if (!blob || blob.byteSize > maximumBytes) {
          resultByPath.set(path, { path });
        } else if (blob.isBinary) {
          resultByPath.set(path, { path, isBinary: true });
        } else if (!blob.isTruncated && blob.text !== null) {
          resultByPath.set(path, { path, content: blob.text });
        } else {
          fallbackPaths.push(path);
        }
      }
      const fallbacks = await mapWithLimit(
        fallbackPaths,
        4,
        async (path): Promise<RepositoryFileContent> => ({
          path,
          content: await this.getFileContent(
            repositoryExternalId,
            path,
            ref,
            maximumBytes,
          ),
        }),
      );
      for (const fallback of fallbacks) {
        resultByPath.set(fallback.path, fallback);
      }
    }
    return paths.map((path) => resultByPath.get(path) ?? { path });
  }

  /** Publishes an inline review comment to the code provider. */
  async publishInlineComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    headSha: string;
    path: string;
    line: number;
    endLine?: number;
    side: "left" | "right";
    body: string;
    idempotencyKey: string;
  }) {
    const side = input.side.toUpperCase();
    const comment = await providerFetch<GitHubReviewComment>(
      this.name,
      `${this.apiUrl}/repositories/${input.repositoryExternalId}/pulls/${input.pullRequestNumber}/comments`,
      {
        method: "POST",
        headers: {
          ...this.headers,
          "Content-Type": "application/json",
          "Idempotency-Key": input.idempotencyKey,
        },
        body: JSON.stringify({
          body: input.body,
          commit_id: input.headSha,
          path: input.path,
          line: input.endLine ?? input.line,
          side,
          // GitHub names a range by its last line, and refuses a start that
          // is the same line.
          ...(input.endLine !== undefined && input.endLine > input.line
            ? { start_line: input.line, start_side: side }
            : {}),
        }),
      },
    );
    return { externalId: String(comment.id) };
  }

  /** Publishes a reply to a top-level GitHub review comment. */
  async replyToInlineThread(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    threadExternalId: string;
    parentCommentExternalId: string;
    body: string;
  }) {
    const comment = await providerFetch<GitHubReviewComment>(
      this.name,
      `${this.apiUrl}/repositories/${input.repositoryExternalId}/pulls/${input.pullRequestNumber}/comments/${encodeURIComponent(input.threadExternalId)}/replies`,
      {
        method: "POST",
        headers: {
          ...this.headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ body: input.body }),
      },
    );
    return { externalId: String(comment.id) };
  }

  /** Posts a conversation comment, which GitHub keeps on the PR's issue. */
  async createPullRequestComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    body: string;
  }) {
    const comment = await providerFetch<GitHubIssueComment>(
      this.name,
      `${this.apiUrl}/repositories/${input.repositoryExternalId}/issues/${input.pullRequestNumber}/comments`,
      {
        method: "POST",
        headers: { ...this.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ body: input.body }),
      },
    );
    return { externalId: String(comment.id) };
  }

  /** Reports a commit status, which branch protection can require by name. */
  async reportStatus(input: ProviderStatusReport) {
    await providerVoid(
      this.name,
      `${this.apiUrl}/repositories/${input.repositoryExternalId}/statuses/${encodeURIComponent(input.headSha)}`,
      {
        method: "POST",
        headers: { ...this.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          state: input.state,
          context: input.name,
          description: input.description,
          target_url: input.targetUrl,
        }),
      },
    );
  }

  /** Rewrites one GitHub conversation comment. */
  async editPullRequestComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    commentExternalId: string;
    body: string;
  }) {
    await providerFetch<GitHubIssueComment>(
      this.name,
      `${this.apiUrl}/repositories/${input.repositoryExternalId}/issues/comments/${encodeURIComponent(input.commentExternalId)}`,
      {
        method: "PATCH",
        headers: { ...this.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ body: input.body }),
      },
    );
  }

  /** Reads paginated general PR comments and non-empty submitted review summaries. */
  async listPullRequestComments(
    repositoryExternalId: string,
    pullRequestNumber: number,
  ): Promise<ProviderPullRequestComment[]> {
    const [comments, reviews] = await Promise.all([
      this.getAllPages<GitHubIssueComment>(
        `${this.apiUrl}/repositories/${repositoryExternalId}/issues/${pullRequestNumber}/comments?per_page=100`,
      ),
      this.getAllPages<GitHubReview>(
        `${this.apiUrl}/repositories/${repositoryExternalId}/pulls/${pullRequestNumber}/reviews?per_page=100`,
      ),
    ]);
    return [
      ...comments.map((comment) => ({
        externalId: `issue-comment:${comment.id}`,
        kind: "comment" as const,
        body: comment.body ?? "",
        author: comment.user?.login ?? "Deleted user",
        authorAvatarUrl: comment.user?.avatar_url,
        ...botAuthor(comment.user),
        createdAt: comment.created_at,
        webUrl: comment.html_url,
      })),
      ...reviews.flatMap((review) =>
        review.state !== "PENDING" && review.body?.trim()
          ? [
              {
                externalId: `review:${review.id}`,
                kind: "review" as const,
                body: review.body,
                author: review.user?.login ?? "Deleted user",
                authorAvatarUrl: review.user?.avatar_url,
                ...botAuthor(review.user),
                createdAt: review.submitted_at ?? "",
                webUrl: review.html_url,
              },
            ]
          : [],
      ),
    ].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        left.externalId.localeCompare(right.externalId),
    );
  }

  /** Lists and normalizes inline review conversations from the provider. */
  async listInlineCommentThreads(
    repositoryExternalId: string,
    pullRequestNumber: number,
  ) {
    const comments = await this.getAllPages<GitHubReviewComment>(
      `${this.apiUrl}/repositories/${repositoryExternalId}/pulls/${pullRequestNumber}/comments?per_page=100`,
    );
    const statuses =
      comments.length > 0
        ? await this.getReviewThreadStatuses(
            repositoryExternalId,
            pullRequestNumber,
          )
        : new Map<string, "open" | "resolved">();
    const repliesByRoot = new Map<number, GitHubReviewComment[]>();
    for (const comment of comments) {
      if (comment.in_reply_to_id === undefined) continue;
      repliesByRoot.set(comment.in_reply_to_id, [
        ...(repliesByRoot.get(comment.in_reply_to_id) ?? []),
        comment,
      ]);
    }
    return comments.flatMap((root) => {
      if (root.in_reply_to_id !== undefined) return [];
      const line = root.line ?? root.original_line;
      if (!line) return [];
      const threadComments = [root, ...(repliesByRoot.get(root.id) ?? [])];
      return [
        {
          externalId: String(root.id),
          path: root.path,
          line,
          side: root.side === "LEFT" ? ("left" as const) : ("right" as const),
          status: statuses.get(String(root.id)) ?? ("unknown" as const),
          webUrl: root.html_url,
          comments: threadComments.map((comment) => ({
            externalId: String(comment.id),
            body: comment.body,
            author: comment.user.login,
            authorAvatarUrl: comment.user.avatar_url,
            ...botAuthor(comment.user),
            createdAt: comment.created_at,
            webUrl: comment.html_url,
          })),
        },
      ];
    });
  }

  /**
   * Resolves or reopens one GitHub review conversation.
   *
   * Resolution lives only in the GraphQL review-thread model, so the REST
   * comment the rest of the application knows a conversation by is translated
   * to its thread node before the mutation runs.
   */
  async setInlineThreadResolution(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    threadExternalId: string;
    resolved: boolean;
  }) {
    const threads = await this.getReviewThreads(
      input.repositoryExternalId,
      input.pullRequestNumber,
    );
    const nodeId = threads.get(input.threadExternalId)?.nodeId;
    if (!nodeId) {
      throw new ProviderError(
        this.name,
        "GitHub did not report a review thread for this conversation",
        404,
      );
    }
    const field = input.resolved
      ? "resolveReviewThread"
      : "unresolveReviewThread";
    const response = await providerFetch<GitHubResolveThreadResponse>(
      this.name,
      this.graphqlUrl(),
      {
        method: "POST",
        headers: { ...this.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          query: `
            mutation ReviewDuckSetReviewThreadResolution($threadId: ID!) {
              ${field}(input: { threadId: $threadId }) {
                thread {
                  isResolved
                }
              }
            }
          `,
          variables: { threadId: nodeId },
        }),
      },
    );
    const failure = response.errors?.[0]?.message;
    if (failure) throw new ProviderError(this.name, failure);
    if (response.data?.[field]?.thread?.isResolved !== input.resolved) {
      throw new ProviderError(
        this.name,
        `GitHub did not ${input.resolved ? "resolve" : "reopen"} this conversation`,
      );
    }
  }

  /** Rewrites one GitHub review comment. */
  async editInlineComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    threadExternalId: string;
    commentExternalId: string;
    body: string;
  }) {
    await providerFetch<GitHubReviewComment>(
      this.name,
      await this.reviewCommentUrl(
        input.repositoryExternalId,
        input.commentExternalId,
      ),
      {
        method: "PATCH",
        headers: { ...this.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ body: input.body }),
      },
    );
  }

  /** Deletes one GitHub review comment. */
  async deleteInlineComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    threadExternalId: string;
    commentExternalId: string;
  }) {
    await providerVoid(
      this.name,
      await this.reviewCommentUrl(
        input.repositoryExternalId,
        input.commentExternalId,
      ),
      { method: "DELETE", headers: this.headers },
      // A conversation is deleted one comment at a time, so a retry of a
      // partial delete re-requests comments that already left. Their absence
      // is the outcome the caller wanted, not a failure to report.
      [404],
    );
  }

  /**
   * Builds the documented route for editing or deleting one review comment.
   *
   * GitHub documents review-comment writes only under `/repos/{owner}/{repo}`,
   * so the repository's full name is read before the request rather than
   * relying on the numeric-id form that reads work through.
   */
  private async reviewCommentUrl(
    repositoryExternalId: string,
    commentExternalId: string,
  ) {
    const repository = await this.repository(repositoryExternalId);
    const [owner, name] = repository.full_name.split("/");
    if (!owner || !name) {
      throw new ProviderError(
        this.name,
        "GitHub did not report a full name for this repository",
      );
    }
    return `${this.apiUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/comments/${encodeURIComponent(commentExternalId)}`;
  }

  /**
   * Enriches REST review comments with thread resolution state.
   *
   * GitHub exposes comments and replies through REST, but only its GraphQL
   * review-thread model includes `isResolved`. Status enrichment is best effort
   * so older enterprise installations or narrower tokens never prevent
   * conversations from loading.
   */
  private async getReviewThreadStatuses(
    repositoryExternalId: string,
    pullRequestNumber: number,
  ) {
    const statuses = new Map<string, "open" | "resolved">();
    try {
      const threads = await this.getReviewThreads(
        repositoryExternalId,
        pullRequestNumber,
      );
      for (const [rootId, { resolved }] of threads) {
        statuses.set(rootId, resolved ? "resolved" : "open");
      }
    } catch (cause) {
      // Resolution metadata is optional; the REST conversation remains usable.
      // A token that lost the scope for it would otherwise report every
      // conversation as unknown with nothing said about why.
      console.warn("GitHub review-thread status enrichment failed", {
        pullRequestNumber,
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }
    return statuses;
  }

  /**
   * Reads the GraphQL review threads, keyed by their root REST comment.
   *
   * The REST conversation carries comment ids, and resolving one takes the
   * thread's own GraphQL node id, so the two identities are collected together
   * on the one walk that already had to happen for resolution state.
   *
   * Failures are raised rather than absorbed. Only the caller knows whether an
   * incomplete answer is tolerable: listing conversations can do without
   * resolution state, but resolving one must not report a thread as missing
   * when the request for it is what failed.
   */
  private async getReviewThreads(
    repositoryExternalId: string,
    pullRequestNumber: number,
  ) {
    const threads = new Map<string, { nodeId: string; resolved: boolean }>();
    const repository = await this.repository(repositoryExternalId);
    if (!repository.node_id) {
      throw new ProviderError(
        this.name,
        "GitHub did not report a node identifier for this repository",
      );
    }

    const visitedCursors = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PROVIDER_PAGES; page++) {
      const response: GitHubReviewThreadsResponse =
        await providerFetch<GitHubReviewThreadsResponse>(
          this.name,
          this.graphqlUrl(),
          {
            method: "POST",
            headers: {
              ...this.headers,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              query: `
                query ReviewDuckReviewThreads(
                  $repositoryId: ID!
                  $number: Int!
                  $after: String
                ) {
                  node(id: $repositoryId) {
                    ... on Repository {
                      pullRequest(number: $number) {
                        reviewThreads(first: 100, after: $after) {
                          nodes {
                            id
                            isResolved
                            comments(first: 1) {
                              nodes {
                                fullDatabaseId
                                replyTo {
                                  fullDatabaseId
                                }
                              }
                            }
                          }
                          pageInfo {
                            hasNextPage
                            endCursor
                          }
                        }
                      }
                    }
                  }
                }
              `,
              variables: {
                repositoryId: repository.node_id,
                number: pullRequestNumber,
                after: cursor,
              },
            }),
          },
        );
      const failure = response.errors?.[0]?.message;
      if (failure) throw new ProviderError(this.name, failure);
      const connection: GitHubReviewThreadsConnection | undefined =
        response.data?.node?.pullRequest?.reviewThreads;
      if (!connection) {
        throw new ProviderError(
          this.name,
          "GitHub did not report the review threads of this pull request",
        );
      }
      for (const thread of connection.nodes) {
        const comment = thread.comments.nodes[0];
        if (!comment) continue;
        // Whichever comment the connection hands back names the root: a reply
        // carries the comment it answers, and the root answers none. Nothing
        // documents the order, and the REST conversation is keyed by its root,
        // so a reply arriving first must not become the key.
        const rootId = comment.replyTo
          ? comment.replyTo.fullDatabaseId
          : comment.fullDatabaseId;
        if (rootId === null || rootId === undefined) continue;
        threads.set(String(rootId), {
          nodeId: thread.id,
          resolved: thread.isResolved,
        });
      }
      if (!connection.pageInfo.hasNextPage) return threads;
      const nextCursor: string | null = connection.pageInfo.endCursor;
      if (!nextCursor || visitedCursors.has(nextCursor)) {
        // More pages are promised but none can be asked for, so what was read
        // describes only part of the pull request.
        throw new ProviderError(
          this.name,
          "GitHub did not return a usable cursor for its review threads",
        );
      }
      visitedCursors.add(nextCursor);
      cursor = nextCursor;
    }
    // A walk that ran out of pages describes only part of the pull request,
    // and a caller resolving one conversation would read the rest as absent.
    throw new ProviderError(
      this.name,
      "GitHub review-thread pagination exceeded its safety limit",
    );
  }

  /**
   * Reads one pull request, sharing a request that is already in flight.
   *
   * Lifecycle and review-state reads fetch the same pull request in parallel
   * with its metadata. Settled reads are never reused, so every new call still
   * sees the provider's current state.
   */
  private pullRequestDetail(repositoryExternalId: string, number: number) {
    const key = `${repositoryExternalId}#${number}`;
    const inFlight = this.pullRequestDetails.get(key);
    if (inFlight) return inFlight;
    const pending = providerFetch<GitHubPull>(
      this.name,
      `${this.apiUrl}/repositories/${repositoryExternalId}/pulls/${number}`,
      { headers: this.headers },
    ).finally(() => this.pullRequestDetails.delete(key));
    this.pullRequestDetails.set(key, pending);
    return pending;
  }

  /**
   * Reads one repository's stable identity once per provider instance.
   *
   * A conversation is deleted one comment at a time and each write needs the
   * repository's owner and name, so without this a five-comment thread would
   * spend five more requests re-reading facts that cannot change underneath it.
   */
  private repository(repositoryExternalId: string, signal?: AbortSignal) {
    if (signal) {
      return providerFetch<GitHubRepository>(
        this.name,
        `${this.apiUrl}/repositories/${repositoryExternalId}`,
        { headers: this.headers, signal },
      );
    }
    const cached = this.repositories.get(repositoryExternalId);
    if (cached) return cached;
    const pending = providerFetch<GitHubRepository>(
      this.name,
      `${this.apiUrl}/repositories/${repositoryExternalId}`,
      { headers: this.headers },
    ).catch((cause: unknown) => {
      // A failed read must not be the answer every later caller receives.
      this.repositories.delete(repositoryExternalId);
      throw cause;
    });
    this.repositories.set(repositoryExternalId, pending);
    return pending;
  }

  /** Searches the repository's default branch, the only one GitHub indexes. */
  async searchCode(input: {
    repositoryExternalId: string;
    names: readonly [string, ...string[]];
    ref: string;
  }) {
    const repository = await this.repository(input.repositoryExternalId);
    const terms = input.names.map((name) => `"${name.replaceAll('"', "")}"`);
    const query = `${terms.join(" ")} in:file repo:${repository.full_name}`;
    const result = await providerFetch<{
      incomplete_results: boolean;
      items: Array<{ path: string }>;
      total_count: number;
    }>(
      this.name,
      `${this.apiUrl}/search/code?per_page=100&q=${encodeURIComponent(query)}`,
      { headers: this.headers },
    );
    return {
      complete:
        !result.incomplete_results && result.total_count <= result.items.length,
      paths: [...new Set(result.items.map(({ path }) => path))],
    };
  }

  /** Fetches file content at a provider revision within the configured size limit. */
  getFileContent(
    repositoryExternalId: string,
    path: string,
    ref: string,
    maximumBytes?: number,
  ) {
    return providerText(
      this.name,
      this.fileContentUrl(repositoryExternalId, path, ref),
      {
        headers: {
          ...this.headers,
          Accept: "application/vnd.github.raw+json",
        },
      },
      maximumBytes,
    );
  }

  /** Fetches raw file bytes at a provider revision within the configured size limit. */
  getFileBytes(
    repositoryExternalId: string,
    path: string,
    ref: string,
    maximumBytes?: number,
  ) {
    return providerBytes(
      this.name,
      this.fileContentUrl(repositoryExternalId, path, ref),
      {
        headers: {
          ...this.headers,
          Accept: "application/vnd.github.raw+json",
        },
      },
      maximumBytes,
    );
  }

  /** Builds the GitHub contents URL for one exact-revision path. */
  private fileContentUrl(
    repositoryExternalId: string,
    path: string,
    ref: string,
  ) {
    return `${this.apiUrl}/repositories/${repositoryExternalId}/contents/${path
      .split("/")
      .map(encodeURIComponent)
      .join("/")}?ref=${encodeURIComponent(ref)}`;
  }

  /** Prefers check runs and fills gaps from the older commit-status API. */
  private normalizeChecks(
    checkRuns: GitHubCheckRun[],
    statuses: GitHubCommitStatus[],
  ): ProviderPullRequestCheck[] {
    const checks = checkRuns.map((check) => ({
      id: `check-${check.id}`,
      name: check.name,
      state: this.checkRunState(check.status, check.conclusion),
      description: check.output?.title?.trim() || undefined,
      webUrl: check.html_url ?? undefined,
    }));
    const seen = new Set(checks.map((check) => check.name));
    for (const status of statuses) {
      if (seen.has(status.context)) continue;
      seen.add(status.context);
      checks.push({
        id: `status-${status.id}`,
        name: status.context,
        state: this.commitStatusState(status.state),
        description: status.description?.trim() || undefined,
        webUrl: status.target_url ?? undefined,
      });
    }
    return checks;
  }

  /** Maps a GitHub check-run status and conclusion onto the shared check model. */
  private checkRunState(
    status: string,
    conclusion: string | null,
  ): ProviderCheckState {
    if (status !== "completed") {
      return status === "queued" ? "queued" : "in_progress";
    }
    if (conclusion === "success") return "success";
    if (
      conclusion === "failure" ||
      conclusion === "timed_out" ||
      conclusion === "action_required" ||
      conclusion === "startup_failure"
    ) {
      return "failure";
    }
    if (conclusion === "cancelled" || conclusion === "canceled") {
      return "cancelled";
    }
    if (conclusion === "skipped") return "skipped";
    return "neutral";
  }

  /** Maps a GitHub commit-status state onto the shared check model. */
  private commitStatusState(state: string): ProviderCheckState {
    if (state === "success") return "success";
    if (state === "pending") return "in_progress";
    if (state === "failure" || state === "error") return "failure";
    return "neutral";
  }

  /** Reads whether this credential can write the repository, if GitHub says. */
  private async repositoryHasMergePermission(repositoryExternalId: string) {
    if (this.installationContents) {
      return this.installationContents === "write";
    }
    try {
      const repository = await this.repository(repositoryExternalId);
      return githubViewerCanMerge(repository.permissions);
    } catch {
      return true;
    }
  }

  /** Picks a merge method the repository still allows. */
  private mergeMethod(repository: GitHubRepository) {
    if (repository.allow_merge_commit !== false) return "merge" as const;
    if (repository.allow_squash_merge !== false) return "squash" as const;
    if (repository.allow_rebase_merge !== false) return "rebase" as const;
    throw new ProviderError(
      this.name,
      "No merge method is enabled for this repository",
    );
  }

  /** Reads the method ReviewDuck would use without making lifecycle sync brittle. */
  private async configuredMergeMethod(repositoryExternalId: string) {
    try {
      return this.mergeMethod(await this.repository(repositoryExternalId));
    } catch (cause) {
      if (
        cause instanceof ProviderError &&
        cause.message === "No merge method is enabled for this repository"
      ) {
        return "none" as const;
      }
      return undefined;
    }
  }

  /**
   * Loads GraphQL mergeability, required-check flags, and reviewDecision.
   * Each isRequired field needs the PR number; omitting it makes GitHub reject
   * check contexts and discards the accompanying bypass permission as well.
   * REST mergeable_state is "blocked" while optional checks are still queued,
   * so these fields are what let merge follow GitHub's own required-only rule.
   */
  private async mergeGateContext(repositoryExternalId: string, number: number) {
    try {
      const repository = await this.repository(repositoryExternalId);
      const [owner, ...nameParts] = repository.full_name.split("/");
      const name = nameParts.join("/");
      if (!owner || !name) return undefined;
      const response = await providerFetch<GitHubMergeGateResponse>(
        this.name,
        this.graphqlUrl(),
        {
          method: "POST",
          headers: {
            ...this.headers,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query:
              "query PullRequestMergeGate($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { headRefOid baseRefOid mergeable mergeStateStatus viewerCanMergeAsAdmin reviewDecision statusCheckRollup { contexts(first: 100) { nodes { __typename ... on CheckRun { databaseId name isRequired(pullRequestNumber: $number) } ... on StatusContext { context isRequired(pullRequestNumber: $number) } } } } } } }",
            variables: { owner, name, number },
          }),
        },
      );
      if (response.errors?.length || !response.data?.repository?.pullRequest) {
        return undefined;
      }
      const pullRequest = response.data.repository.pullRequest;
      const requiredByName = new Map<string, boolean>();
      const requiredById = new Map<string, boolean>();
      for (const node of pullRequest.statusCheckRollup?.contexts?.nodes ?? []) {
        if (!node || typeof node.isRequired !== "boolean") continue;
        if (node.databaseId != null) {
          requiredById.set(`check-${node.databaseId}`, node.isRequired);
        }
        if (node.name) requiredByName.set(node.name, node.isRequired);
        if (node.context) requiredByName.set(node.context, node.isRequired);
      }
      return {
        headSha: pullRequest.headRefOid,
        baseSha: pullRequest.baseRefOid,
        mergeable:
          pullRequest.mergeable === "MERGEABLE"
            ? true
            : pullRequest.mergeable === "CONFLICTING"
              ? false
              : null,
        mergeableState:
          pullRequest.mergeStateStatus?.toLowerCase() ?? "unknown",
        viewerCanMergeAsAdmin: pullRequest.viewerCanMergeAsAdmin,
        reviewDecision: pullRequest.reviewDecision ?? null,
        requiredByName,
        requiredById,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Lists pull-request commits that touched one file, with that file's patch.
   *
   * Commits from before the pull request are dropped. Histories longer than
   * the line-map limit come back without patches.
   */
  async listPullRequestFileCommits(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    path: string;
    headSha: string;
  }) {
    const root = `${this.apiUrl}/repositories/${input.repositoryExternalId}`;
    const [pullCommits, pathCommits] = await Promise.all([
      this.getAllPages<GitHubListedCommit>(
        `${root}/pulls/${input.pullRequestNumber}/commits?per_page=100`,
      ),
      this.getAllPages<GitHubListedCommit>(
        `${root}/commits?sha=${encodeURIComponent(input.headSha)}&path=${encodeURIComponent(input.path)}&per_page=100`,
      ),
    ]);
    const orderedPull = oldestFirstByParent(
      pullCommits.map((commit) => ({
        sha: commit.sha,
        parents: (commit.parents ?? []).map((parent) => parent.sha),
      })),
    );
    const chosen = pullRequestFileCommitShas(
      orderedPull.map((commit) => commit.sha),
      new Set(pathCommits.map((commit) => commit.sha)),
    );
    const bySha = new Map(
      [...pullCommits, ...pathCommits].map((commit) => [commit.sha, commit]),
    );
    const commits = await mapWithLimit(chosen.shas, 4, async (sha) => {
      const listed = bySha.get(sha);
      const merge = (listed?.parents?.length ?? 0) > 1;
      const detail =
        chosen.truncated || merge
          ? undefined
          : await providerFetch<GitHubCommitDetail>(
              this.name,
              `${root}/commits/${sha}`,
              { headers: this.headers },
            );
      const file = detail?.files?.find(
        (entry) =>
          entry.filename === input.path ||
          entry.previous_filename === input.path,
      );
      return this.fileCommitFromGitHub(listed, sha, {
        merge,
        patch:
          chosen.truncated || merge ? null : file ? (file.patch ?? null) : "",
      });
    });
    return { commits, truncated: chosen.truncated };
  }

  /** Normalizes one GitHub commit into the shared file-history shape. */
  private fileCommitFromGitHub(
    listed: GitHubListedCommit | undefined,
    sha: string,
    input: { merge: boolean; patch: string | null },
  ): ProviderFileCommit {
    return {
      sha,
      author:
        listed?.author?.login ?? listed?.commit.author?.name ?? sha.slice(0, 7),
      authoredAt: listed?.commit.author?.date ?? "",
      message: listed?.commit.message ?? "",
      url: listed?.html_url,
      patch: input.patch,
      merge: input.merge,
    };
  }

  /** Maps a GitHub file status to a normalized change type. */
  private changeType(status: string) {
    if (status === "added") return "added" as const;
    if (status === "removed") return "deleted" as const;
    if (status === "renamed") return "renamed" as const;
    return "modified" as const;
  }

  /** Returns the GraphQL endpoint for GitHub.com or GitHub Enterprise Server. */
  private graphqlUrl() {
    const url = new URL(this.apiUrl);
    const path = url.pathname.replace(/\/+$/, "");
    url.pathname = path.endsWith("/api/v3")
      ? `${path.slice(0, -3)}/graphql`
      : `${path}/graphql`;
    url.search = "";
    url.hash = "";
    return url.toString();
  }

  /** Fetches every page of an array or repository-list provider endpoint. */
  private async getAllPages<T>(initialUrl: string): Promise<T[]> {
    const items: T[] = [];
    const visited = new Set<string>();
    let url: string | undefined = initialUrl;
    while (url) {
      if (visited.size >= MAX_PROVIDER_PAGES || visited.has(url)) {
        throw new Error("GitHub pagination exceeded its safety limit");
      }
      const requested = new URL(url);
      const allowed = new URL(this.apiUrl);
      const allowedPath = allowed.pathname.replace(/\/$/, "");
      if (
        requested.origin !== allowed.origin ||
        (allowedPath !== "" &&
          requested.pathname !== allowedPath &&
          !requested.pathname.startsWith(`${allowedPath}/`))
      ) {
        throw new Error("GitHub returned an unsafe pagination URL");
      }
      visited.add(url);
      const response = await providerResponse<T[] | { repositories: T[] }>(
        this.name,
        url,
        { headers: this.headers },
      );
      items.push(
        ...(Array.isArray(response.data)
          ? response.data
          : response.data.repositories),
      );
      if (items.length > MAX_PROVIDER_ITEMS) {
        throw new Error("GitHub pagination exceeded its item limit");
      }
      url = this.nextLink(response.headers.get("link"));
    }
    return items;
  }

  /** Parses the next-page URL from a GitHub Link header. */
  private nextLink(linkHeader: string | null) {
    if (!linkHeader) return undefined;
    for (const part of linkHeader.split(",")) {
      const match = /<([^>]+)>;\s*rel="([^"]+)"/.exec(part.trim());
      if (match?.[2] === "next") return match[1];
    }
    return undefined;
  }
}

/**
 * Explains why a GitHub connection cannot upload comment images, if it cannot.
 *
 * GitHub only accepts attachments from a personal token on GitHub.com; an App
 * installation or an Enterprise Server host is refused by the upload endpoint.
 */
export function githubCommentImageUploadBlocker({
  apiUrl = "https://api.github.com",
  installation,
}: {
  apiUrl?: string;
  installation: boolean;
}) {
  if (!installation && new URL(apiUrl).hostname === "api.github.com") {
    return undefined;
  }
  return "Image uploads need a personal GitHub.com connection with repository write access. Attach the image on GitHub and paste its link here.";
}
