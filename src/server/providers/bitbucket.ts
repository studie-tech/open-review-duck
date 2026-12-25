import { mapWithLimit } from "~/lib/concurrency";
import {
  oldestFirstByParent,
  pullRequestFileCommitShas,
} from "~/lib/line-commit-history";
import { buildProviderLifecycle } from "~/lib/provider-lifecycle";
import {
  type BitbucketMergeabilityCheck,
  bitbucketMergeGate,
} from "~/lib/provider-merge-gate";
import {
  BRANCH_HEAD_MOVED_FAILURE,
  optionalProviderFetch,
  providerBytes,
  providerFetch,
  providerText,
  providerVoid,
} from "./http";
import { collectProviderSourceFiles, loadChangedSource } from "./source-budget";
import { FORK_UNSUPPORTED_FAILURE } from "./status-class";
import type {
  ChangedFilesOptions,
  ConnectionIdentityOptions,
  ProviderCheckState,
  ProviderPullRequestCheck,
  ProviderPullRequestComment,
  ProviderPullRequestLifecycle,
  ProviderPullRequestReviewState,
  ProviderReviewAction,
  ProviderReviewThread,
  ProviderStatusReport,
  PullRequestListOptions,
  PullRequestProvider,
  PullRequestSummary,
  RepositoryBranch,
  RepositoryIdentity,
} from "./types";
import { ProviderError } from "./types";

interface BitbucketPage<T> {
  values: T[];
  next?: string;
}
interface BitbucketLinks {
  html?: { href: string };
  avatar?: { href: string };
}
interface BitbucketAccount {
  type?: string;
  uuid?: string;
  display_name?: string;
  nickname?: string;
  links?: BitbucketLinks;
}
interface BitbucketRepository {
  uuid: string;
  full_name: string;
  is_private: boolean;
  mainbranch?: { name: string } | null;
  links: BitbucketLinks;
}
interface BitbucketBranch {
  name: string;
  target: { hash: string };
  links: BitbucketLinks;
}
interface BitbucketPullRequestEnd {
  repository?: { uuid: string } | null;
  branch: { name: string; default_merge_strategy?: string };
  commit: { hash: string };
}
interface BitbucketPullRequest {
  id: number;
  title: string;
  summary?: { raw?: string };
  state: "OPEN" | "MERGED" | "DECLINED" | "SUPERSEDED";
  draft?: boolean;
  queued?: boolean;
  author?: BitbucketAccount | null;
  source: BitbucketPullRequestEnd;
  destination: BitbucketPullRequestEnd;
  reviewers?: BitbucketAccount[];
  participants?: BitbucketParticipant[];
  links: BitbucketLinks;
}
interface BitbucketParticipant {
  user: BitbucketAccount;
  state?: "approved" | "changes_requested" | null;
}
interface BitbucketFile {
  path: string;
  attributes?: string | string[];
}
interface BitbucketDiffStat {
  status: string;
  old?: BitbucketFile | null;
  new?: BitbucketFile | null;
}
interface BitbucketTreeEntry extends BitbucketFile {
  type: "commit_file" | "commit_directory";
}
interface BitbucketCommitStatus {
  key: string;
  name?: string;
  state: "FAILED" | "INPROGRESS" | "STOPPED" | "SUCCESSFUL";
  description?: string;
  url?: string;
}
interface BitbucketHook {
  uuid: string;
  url: string;
}
interface BitbucketComment {
  id: number;
  content: { raw?: string };
  user?: BitbucketAccount | null;
  created_on: string;
  deleted?: boolean;
  pending?: boolean;
  parent?: { id: number };
  inline?: { path: string; from?: number | null; to?: number | null };
  resolution?: object | null;
  links?: BitbucketLinks;
}
interface BitbucketCommit {
  hash: string;
  date: string;
  message: string;
  author?: { raw?: string; user?: BitbucketAccount };
  parents?: Array<{ hash: string }>;
  links?: BitbucketLinks;
}

const API_URL = "https://api.bitbucket.org/2.0";
const MAX_PROVIDER_PAGES = 200;
const MAX_PROVIDER_ITEMS = 20_000;

/** Folder levels one listing descends; Bitbucket gives up on very deep ones. */
const LISTING_DEPTH = 10;

/** Branches one request looks up, which keeps its address short enough. */
const BRANCH_LOOKUP_SIZE = 20;

/** Matching files one code search returns at most. */
const SEARCH_RESULTS = 100;

const PULL_REQUEST_EVENTS = [
  "pullrequest:created",
  "pullrequest:updated",
  "pullrequest:push",
  "pullrequest:fulfilled",
  "pullrequest:rejected",
] as const;

/** Identifiers ReviewDuck hides in its comments, as HTML comments. */
const HIDDEN_MARKER = /<!-- (reviewduck[\w:-]*) -->/g;
/** The same identifiers in the one form Bitbucket's Markdown does not show. */
const BITBUCKET_MARKER = /\[\/\/\]: # \((reviewduck[\w:-]*)\)/g;

/** Writes a comment for Bitbucket, which shows HTML comments as text. */
function bitbucketMarkdown(body: string) {
  return body.replace(HIDDEN_MARKER, "[//]: # ($1)");
}

/** Reads a comment's text with its hidden identifiers as ReviewDuck wrote them. */
function commentText(comment: BitbucketComment) {
  return (comment.content.raw ?? "").replace(BITBUCKET_MARKER, "<!-- $1 -->");
}

/** Names an account the way Bitbucket's own pages do. */
function accountName(account: BitbucketAccount | null | undefined) {
  return account?.display_name ?? account?.nickname ?? "Former user";
}

/** Lists the ids of accounts that still exist. */
function accountIds(accounts: BitbucketAccount[] | undefined) {
  return accounts?.flatMap(({ uuid }) => (uuid ? [uuid] : []));
}

/** Tells a file from a link to another repository. */
function isSubmodule(file: BitbucketFile) {
  return [file.attributes].flat().includes("subrepository");
}

/** Tells whether a pull request comes from another repository. */
function isFromFork({ destination, source }: BitbucketPullRequest) {
  return source.repository?.uuid !== destination.repository?.uuid;
}

/** Quotes a value for Bitbucket's query language. */
function quoted(value: string) {
  return `"${value.replace(/["\\]/g, "\\$&")}"`;
}

/** Escapes every segment of a path and keeps its slashes. */
function encodedPath(path: string) {
  return path.split("/").map(encodeURIComponent).join("/");
}

/**
 * Talks to Bitbucket Cloud.
 *
 * A repository is identified by the ids of its workspace and of itself, which
 * keep working when either is renamed.
 */
export class BitbucketProvider implements PullRequestProvider {
  readonly name = "bitbucket" as const;
  private readonly headers: Record<string, string>;
  /** Initializes an authenticated provider client. */
  constructor(token: string) {
    this.headers = { Authorization: `Bearer ${token}` };
  }

  /** Fetches the account the API token belongs to. */
  async getConnectionIdentity(options: ConnectionIdentityOptions = {}) {
    const { signal, ...policy } = options;
    const user = await providerFetch<BitbucketAccount & { uuid: string }>(
      this.name,
      `${API_URL}/user`,
      { headers: this.headers, signal },
      policy,
    );
    return { externalAccountId: user.uuid, displayName: accountName(user) };
  }

  /** Lists the repositories of every workspace the account belongs to. */
  async listRepositories(): Promise<RepositoryIdentity[]> {
    const memberships = await this.getAllPages<{
      workspace: { uuid: string };
    }>(`${API_URL}/user/workspaces?pagelen=100`);
    const repositories = await mapWithLimit(
      memberships,
      4,
      async ({ workspace }) => {
        try {
          const found = await this.getAllPages<BitbucketRepository>(
            `${API_URL}/repositories/${encodeURIComponent(workspace.uuid)}?role=member&sort=-updated_on&pagelen=100`,
          );
          return found.map((repository) => ({ repository, workspace }));
        } catch (cause) {
          // A workspace can shut this network out while others stay open.
          const closed = cause instanceof ProviderError && cause.status === 403;
          if (closed && memberships.length > 1) return [];
          throw cause;
        }
      },
    );
    return repositories.flat().map(({ repository, workspace }) => {
      const [owner = "", name = ""] = repository.full_name.split("/");
      return {
        externalId: `${workspace.uuid}/${repository.uuid}`,
        owner,
        name,
        defaultBranch: repository.mainbranch?.name ?? "main",
        webUrl:
          repository.links.html?.href ??
          `https://bitbucket.org/${repository.full_name}`,
        isPrivate: repository.is_private,
      };
    });
  }

  /** Lists every branch visible through the configured credential. */
  async listBranches(
    repositoryExternalId: string,
  ): Promise<RepositoryBranch[]> {
    const [repository, branches] = await Promise.all([
      this.getRepository(repositoryExternalId),
      this.getAllPages<BitbucketBranch>(
        `${this.repositoryUrl(repositoryExternalId)}/refs/branches?pagelen=100`,
      ),
    ]);
    return branches.map((branch) => this.normalizeBranch(branch, repository));
  }

  /** Resolves one branch and rejects arbitrary refs. */
  async getBranch(
    repositoryExternalId: string,
    branch: string,
    signal?: AbortSignal,
  ): Promise<RepositoryBranch> {
    const [repository, resolved] = await Promise.all([
      this.getRepository(repositoryExternalId, signal),
      providerFetch<BitbucketBranch>(
        this.name,
        `${this.repositoryUrl(repositoryExternalId)}/refs/branches/${encodeURIComponent(branch)}`,
        { headers: this.headers, signal },
      ),
    ]);
    return this.normalizeBranch(resolved, repository);
  }

  /** Creates or repairs the one pull-request hook of an imported repository. */
  async ensureRepositoryWebhook(input: {
    repositoryExternalId: string;
    callbackUrl: string;
    secret: string;
  }) {
    const endpoint = `${this.repositoryUrl(input.repositoryExternalId)}/hooks`;
    const hooks = await this.getAllPages<BitbucketHook>(
      `${endpoint}?pagelen=100`,
    );
    const existing = hooks.find(({ url }) => url === input.callbackUrl);
    const hook = await providerFetch<BitbucketHook>(
      this.name,
      existing ? `${endpoint}/${encodeURIComponent(existing.uuid)}` : endpoint,
      this.withBody(existing ? "PUT" : "POST", {
        description: "ReviewDuck",
        url: input.callbackUrl,
        active: true,
        secret: input.secret,
        events: PULL_REQUEST_EVENTS,
      }),
    );
    return [hook.uuid];
  }

  /** Removes the hooks this application registered. */
  async removeRepositoryWebhook(input: {
    repositoryExternalId: string;
    callbackUrl: string;
    remoteHookIds: string[];
  }) {
    const endpoint = `${this.repositoryUrl(input.repositoryExternalId)}/hooks`;
    await Promise.all(
      input.remoteHookIds.map((hookId) =>
        providerVoid(
          this.name,
          `${endpoint}/${encodeURIComponent(hookId)}`,
          { method: "DELETE", headers: this.headers },
          [404],
        ),
      ),
    );
  }

  /** Lists a repository's open pull requests, leaving out those from forks. */
  async listOpenPullRequests(
    repositoryExternalId: string,
    options: PullRequestListOptions = {},
  ) {
    const query = new URLSearchParams({
      q: [
        'state = "OPEN"',
        ...(options.reviewerExternalAccountId
          ? [`reviewers.uuid = ${quoted(options.reviewerExternalAccountId)}`]
          : []),
      ].join(" AND "),
      fields: "+values.reviewers,+values.participants",
      pagelen: "50",
    });
    const pulls = await this.getAllPages<BitbucketPullRequest>(
      `${this.repositoryUrl(repositoryExternalId)}/pullrequests?${query}`,
    );
    return this.normalizeAll(
      repositoryExternalId,
      pulls.filter((pull) => !isFromFork(pull)),
    );
  }

  /** Fetches normalized metadata for one pull request. */
  async getPullRequest(repositoryExternalId: string, number: number) {
    const pull = await this.fetchPullRequest(repositoryExternalId, number);
    if (isFromFork(pull)) {
      throw new ProviderError(this.name, FORK_UNSUPPORTED_FAILURE);
    }
    const [summary] = await this.normalizeAll(repositoryExternalId, [pull]);
    if (!summary) throw new Error("The pull request was not normalized");
    return summary;
  }

  /** Fetches the connected account's decision and everybody's count. */
  async getPullRequestReviewState(
    repositoryExternalId: string,
    number: number,
  ): Promise<ProviderPullRequestReviewState> {
    const [actor, pull] = await Promise.all([
      this.getConnectionIdentity(),
      this.fetchPullRequest(repositoryExternalId, number),
    ]);
    const participants = pull.participants ?? [];
    const decision =
      participants.find(({ user }) => user.uuid === actor.externalAccountId)
        ?.state ?? "none";
    const unavailableReason =
      pull.state === "OPEN"
        ? undefined
        : "This pull request is no longer open for review.";
    /** Counts the people who came to one decision. */
    const count = (state: "approved" | "changes_requested") =>
      participants.filter((participant) => participant.state === state).length;
    return {
      decision,
      actorName: actor.displayName,
      approvedCount: count("approved"),
      changesRequestedCount: count("changes_requested"),
      canApprove: !unavailableReason && decision !== "approved",
      canRequestChanges: !unavailableReason && decision !== "changes_requested",
      canClear: !unavailableReason && decision !== "none",
      requestChangesRequiresBody: false,
      unavailableReason,
    };
  }

  /**
   * Approves, requests changes, or withdraws either. Bitbucket keeps no text
   * with a decision, so a reason becomes a comment. It goes first and is taken
   * back when the decision fails, so that neither stands without the other.
   */
  async setPullRequestReviewDecision(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    headSha: string;
    action: ProviderReviewAction;
    body?: string;
  }) {
    const endpoint = this.pullRequestUrl(input);
    if (input.action === "clear") {
      const { decision } = await this.getPullRequestReviewState(
        input.repositoryExternalId,
        input.pullRequestNumber,
      );
      if (decision === "none") return;
      await providerVoid(
        this.name,
        `${endpoint}/${decision === "approved" ? "approve" : "request-changes"}`,
        { method: "DELETE", headers: this.headers },
        [404],
      );
      return;
    }
    await this.fetchPullRequestAt(input);
    const reason = input.body?.trim()
      ? await this.createPullRequestComment({ ...input, body: input.body })
      : undefined;
    try {
      await providerVoid(
        this.name,
        `${endpoint}/${input.action === "approve" ? "approve" : "request-changes"}`,
        { method: "POST", headers: this.headers },
      );
    } catch (cause) {
      if (reason) {
        // What the reviewer has to hear about is the decision that failed.
        await providerVoid(
          this.name,
          `${endpoint}/comments/${encodeURIComponent(reason.externalId)}`,
          { method: "DELETE", headers: this.headers },
        ).catch(() => undefined);
      }
      throw cause;
    }
  }

  /** Fetches build statuses and what Bitbucket says about merging. */
  async getPullRequestLifecycle(
    repositoryExternalId: string,
    number: number,
  ): Promise<ProviderPullRequestLifecycle> {
    const endpoint = this.pullRequestUrl({
      repositoryExternalId,
      pullRequestNumber: number,
    });
    const pull = await this.fetchPullRequest(repositoryExternalId, number);
    const [headSha, statuses, mergeChecks] = await Promise.all([
      this.fullHash(repositoryExternalId, pull.source.commit.hash),
      this.allowed(
        this.getAllPages<BitbucketCommitStatus>(
          `${endpoint}/statuses?pagelen=100`,
        ),
      ),
      pull.state === "OPEN" ? this.mergeabilityChecks(endpoint) : undefined,
    ]);
    const gate = bitbucketMergeGate({
      state: pull.state,
      draft: pull.draft,
      queued: pull.queued,
      checks: mergeChecks,
    });
    return buildProviderLifecycle({
      checks: (statuses ?? []).map((status) => this.normalizeStatus(status)),
      checksUnavailable: statuses === undefined,
      pullRequestState: this.pullRequestState(pull),
      headSha,
      mergeable: gate.mergeable,
      canMerge: gate.canMerge,
      mergeBypassPermission: "unsupported",
      canBypassMergeRequirements: false,
      mergeBlockedReason: gate.mergeBlockedReason,
      mergeBlockedFix: gate.mergeBlockedFix,
      mergeActionLabel: "Merge",
      hasMergePermission: gate.hasMergePermission,
    });
  }

  /**
   * Publishes a draft for review. Bitbucket takes a missing field of a pull
   * request as an empty one, so the rest of it goes along unchanged.
   */
  async markPullRequestReadyForReview(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
  }) {
    const current = await this.fetchPullRequest(
      input.repositoryExternalId,
      input.pullRequestNumber,
    );
    const pull = await providerFetch<BitbucketPullRequest>(
      this.name,
      this.pullRequestUrl(input),
      this.withBody("PUT", {
        title: current.title,
        description: current.summary?.raw ?? "",
        reviewers: accountIds(current.reviewers)?.map((uuid) => ({ uuid })),
        draft: false,
      }),
    );
    if (pull.draft) {
      throw new ProviderError(
        this.name,
        "Bitbucket did not mark this pull request ready for review",
      );
    }
  }

  /**
   * Merges the way the target branch is set up to. A branch with a merge queue
   * queues the pull request instead, and a slow merge finishes later.
   */
  async mergePullRequest(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    headSha: string;
    bypassRequirements?: boolean;
  }) {
    if (input.bypassRequirements) {
      throw new ProviderError(
        this.name,
        "Bitbucket does not support bypassing merge checks through its API",
      );
    }
    const pull = await this.fetchPullRequestAt(input);
    await providerVoid(
      this.name,
      `${this.pullRequestUrl(input)}/merge`,
      this.withBody("POST", {
        type: "pullrequest_merge_parameters",
        merge_strategy: pull.destination.branch.default_merge_strategy,
      }),
    );
  }

  /** Resolves the commit a pull request branched off from. */
  async getPullRequestDiffBase(
    repositoryExternalId: string,
    baseSha: string,
    headSha: string,
  ) {
    const commit = await providerFetch<{ hash: string }>(
      this.name,
      `${this.repositoryUrl(repositoryExternalId)}/merge-base/${encodeURIComponent(`${headSha}..${baseSha}`)}`,
      { headers: this.headers },
    );
    return this.fullHash(repositoryExternalId, commit.hash);
  }

  /** Fetches the changed source files required for static analysis. */
  async getChangedFiles(
    repositoryExternalId: string,
    number: number,
    options?: ChangedFilesOptions,
  ) {
    const pull = await this.getPullRequest(repositoryExternalId, number);
    const diffBaseSha = await this.getPullRequestDiffBase(
      repositoryExternalId,
      pull.baseSha,
      pull.headSha,
    );
    // Bitbucket names the newer commit first, the other way around from Git.
    const changes = await this.getAllPages<BitbucketDiffStat>(
      `${this.repositoryUrl(repositoryExternalId)}/diffstat/${encodeURIComponent(`${pull.headSha}..${diffBaseSha}`)}?topic=true&pagelen=500`,
    );
    const files = changes.flatMap((change) => {
      const deleted = change.status === "removed" || !change.new;
      const file = deleted ? change.old : change.new;
      if (!file || isSubmodule(file)) return [];
      return [{ deleted, path: file.path, ...change }];
    });
    return collectProviderSourceFiles(
      files,
      options?.maximumSourceBytes,
      ({ deleted, old, path, status }) => {
        const added = !deleted && !old;
        const ref = deleted ? diffBaseSha : pull.headSha;
        return loadChangedSource({
          loadSource: options?.loadSource,
          path,
          previousPath: deleted ? undefined : old?.path,
          previousFetchPath: old?.path ?? path,
          ref,
          previousRef: diffBaseSha,
          changeType: deleted
            ? "deleted"
            : added
              ? "added"
              : status === "renamed"
                ? "renamed"
                : "modified",
          needsPrevious: !added && !deleted,
          oversizedHash: `${ref}:${path}`,
          getFileContent: (contentPath, contentRef) =>
            this.getFileContent(repositoryExternalId, contentPath, contentRef),
        });
      },
    );
  }

  /** Lists regular files from one exact commit. */
  async listRepositoryFiles(repositoryExternalId: string, ref: string) {
    const files: string[] = [];
    const folders = [""];
    for (const folder of folders) {
      const entries = await this.getAllPages<BitbucketTreeEntry>(
        `${this.sourceUrl(repositoryExternalId, folder, ref)}${folder && "/"}?max_depth=${LISTING_DEPTH}&pagelen=100&fields=next,values.type,values.path,values.attributes`,
      );
      const level = folder ? folder.split("/").length : 0;
      for (const entry of entries) {
        if (entry.type === "commit_file") {
          if (!isSubmodule(entry)) files.push(entry.path);
        } else if (entry.path.split("/").length === level + LISTING_DEPTH) {
          folders.push(entry.path);
        }
      }
      if (files.length > MAX_PROVIDER_ITEMS) {
        throw new Error("Bitbucket listed more files than its item limit");
      }
    }
    return files;
  }

  /** Fetches file content at a revision within the configured size limit. */
  getFileContent(
    repositoryExternalId: string,
    path: string,
    ref: string,
    maximumBytes?: number,
  ) {
    return this.unlessInLargeFileStorage(
      providerText(
        this.name,
        this.sourceUrl(repositoryExternalId, path, ref),
        { headers: this.headers },
        maximumBytes,
      ),
    );
  }

  /** Fetches raw file bytes at a revision within the configured size limit. */
  getFileBytes(
    repositoryExternalId: string,
    path: string,
    ref: string,
    maximumBytes?: number,
  ) {
    return this.unlessInLargeFileStorage(
      providerBytes(
        this.name,
        this.sourceUrl(repositoryExternalId, path, ref),
        { headers: this.headers },
        maximumBytes,
      ),
    );
  }

  /** Searches the default branch, the only one Bitbucket indexes, for a name. */
  async searchCode(input: {
    repositoryExternalId: string;
    names: readonly [string, ...string[]];
    ref: string;
  }) {
    const { full_name } = await this.getRepository(input.repositoryExternalId);
    const [workspace = "", slug = ""] = full_name.split("/");
    const found = await providerFetch<{
      matched_files: Array<{ path: string }>;
      pagination?: { has_more?: boolean };
    }>(
      this.name,
      `${API_URL}/workspaces/${encodeURIComponent(workspace)}/codesearch`,
      this.withBody("POST", {
        query: {
          search_term: input.names[0],
          filters: { attribute: "repository", eq: slug },
        },
        config: { max_results: SEARCH_RESULTS },
      }),
    );
    return {
      complete: !found.pagination?.has_more,
      paths: [...new Set(found.matched_files.map(({ path }) => path))],
    };
  }

  /** Lists conversations on lines, each with its replies. */
  async listInlineCommentThreads(
    repositoryExternalId: string,
    pullRequestNumber: number,
  ) {
    const conversations = await this.conversations(
      repositoryExternalId,
      pullRequestNumber,
    );
    return conversations.flatMap(
      ({ comments, root }): ProviderReviewThread[] => {
        const line = root.inline?.to ?? root.inline?.from;
        if (!root.inline || !line) return [];
        return [
          {
            externalId: String(root.id),
            path: root.inline.path,
            line,
            side: root.inline.to ? "right" : "left",
            status: root.resolution ? "resolved" : "open",
            webUrl: root.links?.html?.href,
            comments: comments.map((comment) => this.normalizeComment(comment)),
          },
        ];
      },
    );
  }

  /** Lists the comments that are not about a line of code. */
  async listPullRequestComments(
    repositoryExternalId: string,
    pullRequestNumber: number,
  ) {
    const conversations = await this.conversations(
      repositoryExternalId,
      pullRequestNumber,
    );
    return conversations
      .filter(({ root }) => !root.inline?.to && !root.inline?.from)
      .flatMap(({ comments }) => comments)
      .map(
        (comment): ProviderPullRequestComment => ({
          ...this.normalizeComment(comment),
          kind: "comment",
        }),
      );
  }

  /** Publishes a comment on one line or on several. */
  publishInlineComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    path: string;
    line: number;
    endLine?: number;
    side: "left" | "right";
    body: string;
  }) {
    const end = input.endLine ?? input.line;
    const several = end > input.line;
    return this.postComment(input, {
      inline: {
        path: input.path,
        ...(input.side === "left"
          ? { from: end, ...(several && { start_from: input.line }) }
          : { to: end, ...(several && { start_to: input.line }) }),
      },
    });
  }

  /** Posts a comment outside any line of code. */
  createPullRequestComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    body: string;
  }) {
    return this.postComment(input);
  }

  /** Publishes a reply inside an existing conversation. */
  replyToInlineThread(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    threadExternalId: string;
    body: string;
  }) {
    return this.postComment(input, {
      parent: { id: Number(input.threadExternalId) },
    });
  }

  /** Rewrites a comment outside any line of code. */
  editPullRequestComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    commentExternalId: string;
    body: string;
  }) {
    return this.editInlineComment(input);
  }

  /** Rewrites one comment. */
  async editInlineComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    commentExternalId: string;
    body: string;
  }) {
    await providerVoid(
      this.name,
      this.commentUrl(input, input.commentExternalId),
      this.withBody("PUT", { content: { raw: bitbucketMarkdown(input.body) } }),
    );
  }

  /** Deletes one comment; one that is already gone counts as deleted. */
  async deleteInlineComment(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    commentExternalId: string;
  }) {
    await providerVoid(
      this.name,
      this.commentUrl(input, input.commentExternalId),
      { method: "DELETE", headers: this.headers },
      [404],
    );
  }

  /** Resolves or reopens a conversation, whatever state it is in already. */
  async setInlineThreadResolution(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    threadExternalId: string;
    resolved: boolean;
  }) {
    await providerVoid(
      this.name,
      `${this.commentUrl(input, input.threadExternalId)}/resolve`,
      { method: input.resolved ? "POST" : "DELETE", headers: this.headers },
      [input.resolved ? 409 : 404],
    );
  }

  /** Reports a build status on a commit. */
  async reportStatus(input: ProviderStatusReport) {
    await providerVoid(
      this.name,
      `${this.repositoryUrl(input.repositoryExternalId)}/commit/${encodeURIComponent(input.headSha)}/statuses/build`,
      this.withBody("POST", {
        key: input.name,
        name: input.name,
        state:
          input.state === "pending"
            ? "INPROGRESS"
            : input.state === "failure"
              ? "FAILED"
              : "SUCCESSFUL",
        description: input.description,
        // Bitbucket wants an address, so the pull request stands in for one.
        url:
          input.targetUrl ??
          `https://bitbucket.org/${encodedPath(input.repositoryExternalId)}/pull-requests/${input.pullRequestNumber}`,
      }),
    );
  }

  /** Lists the pull request's commits that touched a file, with its diffs. */
  async listPullRequestFileCommits(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    path: string;
    headSha: string;
  }) {
    const repository = this.repositoryUrl(input.repositoryExternalId);
    const pullCommits = await this.getAllPages<BitbucketCommit>(
      `${this.pullRequestUrl(input)}/commits?pagelen=100`,
    );
    const byHash = new Map(pullCommits.map((commit) => [commit.hash, commit]));
    // What the branch grew from is excluded, or a file's whole past comes too.
    const outside = pullCommits
      .flatMap(({ parents }) => parents?.map(({ hash }) => hash) ?? [])
      .filter((hash) => !byHash.has(hash));
    const query = new URLSearchParams({ path: input.path, pagelen: "100" });
    for (const hash of new Set(outside)) query.append("exclude", hash);
    const pathCommits = await this.getAllPages<BitbucketCommit>(
      `${repository}/commits/${encodeURIComponent(input.headSha)}?${query}`,
    );
    const chosen = pullRequestFileCommitShas(
      oldestFirstByParent(
        pullCommits.map(({ hash, parents }) => ({
          sha: hash,
          parents: parents?.map((parent) => parent.hash) ?? [],
        })),
      ).map(({ sha }) => sha),
      new Set(pathCommits.map(({ hash }) => hash)),
    );
    const commits = await mapWithLimit(chosen.shas, 4, async (sha) => {
      const commit = byHash.get(sha);
      const merge = (commit?.parents?.length ?? 0) > 1;
      return {
        sha,
        author:
          commit?.author?.user?.display_name ??
          commit?.author?.raw?.replace(/\s*<[^>]*>$/, "") ??
          sha.slice(0, 7),
        authoredAt: commit?.date ?? "",
        message: commit?.message ?? "",
        url: commit?.links?.html?.href,
        patch:
          merge || chosen.truncated
            ? null
            : await this.filePatch(repository, sha, input.path),
        merge,
      };
    });
    return { commits, truncated: chosen.truncated };
  }

  /** Reads the hunks one commit changed in a file. */
  private async filePatch(repository: string, sha: string, path: string) {
    const diff = await providerText(
      this.name,
      `${repository}/diff/${encodeURIComponent(sha)}?path=${encodeURIComponent(path)}`,
      { headers: this.headers },
    );
    if (diff === undefined) return null;
    const hunks = diff.search(/^@@ /m);
    return hunks < 0 ? "" : diff.slice(hunks);
  }

  /** Builds the address of a repository from the two ids that name it. */
  private repositoryUrl(repositoryExternalId: string) {
    return `${API_URL}/repositories/${encodedPath(repositoryExternalId)}`;
  }

  /** Builds the address of a pull request. */
  private pullRequestUrl(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
  }) {
    return `${this.repositoryUrl(input.repositoryExternalId)}/pullrequests/${input.pullRequestNumber}`;
  }

  /** Builds the address of a pull request's comment. */
  private commentUrl(
    input: { repositoryExternalId: string; pullRequestNumber: number },
    commentExternalId: string,
  ) {
    return `${this.pullRequestUrl(input)}/comments/${encodeURIComponent(commentExternalId)}`;
  }

  /** Builds the address of a file or folder at one revision. */
  private sourceUrl(repositoryExternalId: string, path: string, ref: string) {
    return `${this.repositoryUrl(repositoryExternalId)}/src/${encodeURIComponent(ref)}/${encodedPath(path)}`;
  }

  /** Describes a request that sends JSON. */
  private withBody(method: "POST" | "PUT", body: object): RequestInit {
    return {
      method,
      headers: { ...this.headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    };
  }

  /** Fetches what Bitbucket knows about a repository. */
  private getRepository(repositoryExternalId: string, signal?: AbortSignal) {
    return providerFetch<BitbucketRepository>(
      this.name,
      this.repositoryUrl(repositoryExternalId),
      { headers: this.headers, signal },
    );
  }

  /** Fetches a pull request as Bitbucket describes it. */
  private fetchPullRequest(repositoryExternalId: string, number: number) {
    return providerFetch<BitbucketPullRequest>(
      this.name,
      this.pullRequestUrl({ repositoryExternalId, pullRequestNumber: number }),
      { headers: this.headers },
    );
  }

  /**
   * Fetches a pull request that still has the reviewed revision. Bitbucket
   * takes decisions and merges without a revision, so this is what refuses
   * one about code nobody looked at.
   */
  private async fetchPullRequestAt(input: {
    repositoryExternalId: string;
    pullRequestNumber: number;
    headSha: string;
  }) {
    const pull = await this.fetchPullRequest(
      input.repositoryExternalId,
      input.pullRequestNumber,
    );
    if (!input.headSha.startsWith(pull.source.commit.hash)) {
      throw new ProviderError(this.name, BRANCH_HEAD_MOVED_FAILURE, 409);
    }
    return pull;
  }

  /** Posts a comment and returns its id. */
  private async postComment(
    input: {
      repositoryExternalId: string;
      pullRequestNumber: number;
      body: string;
    },
    placement: object = {},
  ) {
    const comment = await providerFetch<BitbucketComment>(
      this.name,
      `${this.pullRequestUrl(input)}/comments`,
      this.withBody("POST", {
        content: { raw: bitbucketMarkdown(input.body) },
        ...placement,
      }),
    );
    return { externalId: String(comment.id) };
  }

  /** Groups a pull request's comments by the comment each started with. */
  private async conversations(
    repositoryExternalId: string,
    pullRequestNumber: number,
  ) {
    const comments = await this.getAllPages<BitbucketComment>(
      `${this.pullRequestUrl({ repositoryExternalId, pullRequestNumber })}/comments?pagelen=100`,
    );
    const byId = new Map(comments.map((comment) => [comment.id, comment]));
    const conversations = new Map<
      number,
      { root: BitbucketComment; comments: BitbucketComment[] }
    >();
    for (const comment of comments) {
      let root = comment;
      const seen = new Set([root.id]);
      while (root.parent) {
        const parent = byId.get(root.parent.id);
        if (!parent || seen.has(parent.id)) break;
        seen.add(parent.id);
        root = parent;
      }
      const conversation = conversations.get(root.id) ?? { root, comments: [] };
      conversations.set(root.id, conversation);
      if (!comment.deleted && !comment.pending) {
        conversation.comments.push(comment);
      }
    }
    return [...conversations.values()].filter(
      (conversation) => conversation.comments.length > 0,
    );
  }

  /** Converts a comment into ReviewDuck's normalized model. */
  private normalizeComment(comment: BitbucketComment) {
    return {
      externalId: String(comment.id),
      body: commentText(comment),
      author: accountName(comment.user),
      authorAvatarUrl: comment.user?.links?.avatar?.href,
      ...(comment.user?.type &&
        comment.user.type !== "user" && { authorIsBot: true }),
      createdAt: comment.created_on,
      webUrl: comment.links?.html?.href,
    };
  }

  /** Converts a branch into ReviewDuck's normalized model. */
  private normalizeBranch(
    branch: BitbucketBranch,
    repository: BitbucketRepository,
  ): RepositoryBranch {
    return {
      name: branch.name,
      sha: branch.target.hash,
      webUrl:
        branch.links.html?.href ??
        `https://bitbucket.org/${repository.full_name}/branch/${encodedPath(branch.name)}`,
      isDefault: branch.name === repository.mainbranch?.name,
    };
  }

  /** Converts a build status into the shared check model. */
  private normalizeStatus(
    status: BitbucketCommitStatus,
  ): ProviderPullRequestCheck {
    const states: Record<BitbucketCommitStatus["state"], ProviderCheckState> = {
      FAILED: "failure",
      INPROGRESS: "in_progress",
      STOPPED: "cancelled",
      SUCCESSFUL: "success",
    };
    return {
      id: `status-${status.key}`,
      name: status.name || status.key,
      state: states[status.state],
      description: status.description || undefined,
      webUrl: status.url,
    };
  }

  /** Names a pull request's state the way every provider's is named. */
  private pullRequestState(pull: BitbucketPullRequest) {
    if (pull.state === "MERGED") return "merged";
    if (pull.state !== "OPEN") return "closed";
    return pull.draft ? "draft" : "open";
  }

  /** Converts pull requests into ReviewDuck's normalized model. */
  private async normalizeAll(
    repositoryExternalId: string,
    pulls: BitbucketPullRequest[],
  ): Promise<PullRequestSummary[]> {
    const fullHash = await this.fullHashes(
      repositoryExternalId,
      pulls.flatMap(({ destination, source }) => [source, destination]),
    );
    return pulls.map((pull) => ({
      externalId: String(pull.id),
      number: pull.id,
      title: pull.title,
      description: pull.summary?.raw || undefined,
      authorLogin: pull.author?.nickname ?? accountName(pull.author),
      authorAvatarUrl: pull.author?.links?.avatar?.href,
      authorExternalId: pull.author?.uuid,
      reviewerExternalIds: accountIds(pull.reviewers),
      sourceBranch: pull.source.branch.name,
      targetBranch: pull.destination.branch.name,
      headSha: fullHash(pull.source.commit.hash),
      baseSha: fullHash(pull.destination.commit.hash),
      state: this.pullRequestState(pull),
      webUrl: pull.links.html?.href ?? "",
      additions: 0,
      deletions: 0,
      changedFiles: 0,
      labels: [],
    }));
  }

  /**
   * Completes the shortened hashes pull requests come with. Branches carry the
   * full hash of their newest commit and can be asked for together, so only
   * what their branch has moved away from takes a request each.
   */
  private async fullHashes(
    repositoryExternalId: string,
    ends: BitbucketPullRequestEnd[],
  ) {
    const full = new Map<string, string>();
    /** Lists the hashes that are still short. */
    const missing = () =>
      [...new Set(ends.map(({ commit }) => commit.hash))].filter(
        (hash) => hash.length < 40 && !full.has(hash),
      );
    if (missing().length > 2) {
      const names = [...new Set(ends.map(({ branch }) => branch.name))];
      const groups = Array.from(
        { length: Math.ceil(names.length / BRANCH_LOOKUP_SIZE) },
        (_, index) =>
          names.slice(
            index * BRANCH_LOOKUP_SIZE,
            (index + 1) * BRANCH_LOOKUP_SIZE,
          ),
      );
      const found = await mapWithLimit(groups, 4, (group) => {
        const query = new URLSearchParams({
          q: group.map((name) => `name = ${quoted(name)}`).join(" OR "),
          fields: "next,values.target.hash",
          pagelen: "100",
        });
        return this.getAllPages<Pick<BitbucketBranch, "target">>(
          `${this.repositoryUrl(repositoryExternalId)}/refs/branches?${query}`,
        );
      });
      const tips = found.flat().map(({ target }) => target.hash);
      for (const hash of missing()) {
        const tip = tips.find((candidate) => candidate.startsWith(hash));
        if (tip) full.set(hash, tip);
      }
    }
    await mapWithLimit(missing(), 4, async (hash) => {
      full.set(hash, await this.fullHash(repositoryExternalId, hash));
    });
    return (hash: string) => full.get(hash) ?? hash;
  }

  /** Completes one shortened hash, unless its commit is gone. */
  private async fullHash(repositoryExternalId: string, hash: string) {
    if (hash.length >= 40) return hash;
    const commit = await optionalProviderFetch<{ hash: string }>(
      this.name,
      `${this.repositoryUrl(repositoryExternalId)}/commit/${encodeURIComponent(hash)}?fields=hash`,
      { headers: this.headers },
    );
    return commit?.hash ?? hash;
  }

  /** Reads what stands in the way of a merge, when Bitbucket can tell. */
  private async mergeabilityChecks(endpoint: string) {
    try {
      const { values } = await providerFetch<{
        values: BitbucketMergeabilityCheck[];
      }>(this.name, `${endpoint}/mergeability/checks`, {
        headers: this.headers,
      });
      return values;
    } catch (cause) {
      // Bitbucket answers 500 while a custom merge check has no result.
      const unanswered =
        cause instanceof ProviderError &&
        (cause.status === 404 || (cause.status ?? 0) >= 500);
      if (unanswered) return undefined;
      throw cause;
    }
  }

  /** Answers nothing for a read the token has no permission for. */
  private async allowed<T>(read: Promise<T>) {
    try {
      return await read;
    } catch (cause) {
      if (
        cause instanceof ProviderError &&
        cause.status === 403 &&
        !/rate limit/i.test(cause.message)
      ) {
        return undefined;
      }
      throw cause;
    }
  }

  /** Leaves out files kept in Git LFS, which redirect to another host. */
  private async unlessInLargeFileStorage<T>(content: Promise<T>) {
    try {
      return await content;
    } catch (cause) {
      if (cause instanceof ProviderError && cause.status === 301) {
        return undefined;
      }
      throw cause;
    }
  }

  /** Fetches every page of a paginated endpoint. */
  private async getAllPages<T>(initialUrl: string): Promise<T[]> {
    const items: T[] = [];
    let url: string | undefined = initialUrl;
    for (let page = 0; url; page++) {
      if (page >= MAX_PROVIDER_PAGES || items.length > MAX_PROVIDER_ITEMS) {
        throw new Error("Bitbucket pagination exceeded its safety limit");
      }
      // The token goes along, so the next page has to be Bitbucket's own.
      if (!url.startsWith(`${API_URL}/`)) {
        throw new Error("Bitbucket returned an invalid pagination link");
      }
      const response: BitbucketPage<T> = await providerFetch<BitbucketPage<T>>(
        this.name,
        url,
        { headers: this.headers },
      );
      items.push(...response.values);
      url = response.next;
    }
    return items;
  }
}
