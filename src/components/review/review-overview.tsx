"use client";

import {
  ArrowRight,
  CheckCheck,
  ChevronRight,
  CircleX,
  Clock3,
  ExternalLink,
  GitBranch,
  GitPullRequestClosed,
  History,
  LoaderCircle,
  MessageSquareText,
  Sparkles,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { ShortcutHint } from "~/components/command-center";
import { Button } from "~/components/ui/button";
import { decodeEntities, protectCodeEntities } from "~/lib/html-entities";
import type { MergeRisk, MergeRiskLevel } from "~/lib/merge-risk";
import { countLabel } from "~/lib/plural";
import { providerLabel } from "~/lib/provider-labels";
import { pullRequestEnded } from "~/lib/provider-lifecycle";
import type { ProviderMergeBlockedFix } from "~/lib/provider-merge-gate";
import { severityRank, threadBotFinding } from "~/lib/review-bots";
import type { ReviewFileEntry } from "~/lib/review-files";
import { reviewShortcuts } from "~/lib/review-shortcuts";
import { cn } from "~/lib/utils";
import type { RouterOutputs } from "~/trpc/react";
import { DiscussionImageViewer } from "./discussion-image-viewer";
import { FindingSeverityBadge } from "./finding-severity-badge";
import { ReviewChangeComposition } from "./review-change-composition";
import type { ProviderDiscussionThread } from "./review-discussions";
import { ProviderCommentBody } from "./review-workspace-markdown";
import { useReviewDialogFocus } from "./use-review-dialog-focus";

type WorkspaceData = RouterOutputs["review"]["workspace"];
type PullRequest = WorkspaceData["pullRequest"];
type Concept = WorkspaceData["concepts"][number];
type DeepReviewRun = NonNullable<RouterOutputs["review"]["deepReviewFindings"]>;
type DeepReviewFinding = DeepReviewRun["findings"][number];
type ProviderLifecycle = RouterOutputs["review"]["providerLifecycle"];

/** How far the AI review of this revision has come. */
export type OverviewAiReview =
  | "unavailable"
  | "not_run"
  | "running"
  | "finished"
  | "incomplete"
  | "skipped";

/** Condenses the state of the AI review into what the overview reports. */
export function overviewAiReviewState(input: {
  available: boolean;
  running: boolean;
  terminalState?: DeepReviewRun["terminalState"];
}): OverviewAiReview {
  if (input.running) return "running";
  if (!input.terminalState) return input.available ? "not_run" : "unavailable";
  if (input.terminalState === "skipped") return "skipped";
  return input.terminalState === "partial" || input.terminalState === "failed"
    ? "incomplete"
    : "finished";
}

/**
 * Picks the findings of an AI review that call for the reviewer.
 *
 * The run also keeps what it refuted, merged into another finding or could not
 * place in the change. Those stay in its results without raising the risk.
 */
export function overviewFindings(
  findings: readonly DeepReviewFinding[] | undefined,
) {
  return (
    findings?.filter(
      ({ earlierRevision, publishable }) => publishable || earlierRevision,
    ) ?? []
  );
}

const RISK_COPY: Record<MergeRiskLevel, { title: string; tone: string }> = {
  low: { title: "Low merge risk", tone: "text-success" },
  medium: {
    title: "Medium merge risk",
    tone: "text-amber-700 dark:text-amber-200",
  },
  high: { title: "High merge risk", tone: "text-coral" },
};

/** Merge blocks that nothing else on the page already reports. */
const REPORTED_MERGE_BLOCKS = new Set<ProviderMergeBlockedFix>([
  "resolve_conflicts",
  "update_branch",
  "rebase",
  "address_review",
]);

const cardClass =
  "overflow-hidden rounded-2xl border border-line bg-panel/70 min-w-0";

/** Titles one card of the overview. */
function CardHeading({
  children,
  count,
}: {
  children: ReactNode;
  count?: number;
}) {
  return (
    <h3 className="text-cloud flex items-center justify-between gap-3 px-4 pt-4 pb-3 text-sm font-medium sm:px-5">
      {children}
      {count !== undefined && count > 0 && (
        <span className="text-mist text-xs font-normal tabular-nums">
          {count}
        </span>
      )}
    </h3>
  );
}

/**
 * One thing that needs the reviewer.
 *
 * It opens in the review, or on the provider when there is no line in this
 * revision to open; without either it is a plain statement.
 */
function AttentionRow({
  detail,
  href,
  icon,
  onOpen,
  title,
}: {
  detail?: ReactNode;
  href?: string;
  icon: ReactNode;
  onOpen?: () => void;
  title: ReactNode;
}) {
  const content = (
    <>
      <span className="mt-0.5 grid h-4 shrink-0 place-items-center">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="text-cloud block text-xs leading-5 break-words">
          {title}
        </span>
        {detail && (
          <span className="text-mist mt-0.5 block text-[11px] leading-4 break-words">
            {detail}
          </span>
        )}
      </span>
    </>
  );
  const rowClass = "flex w-full items-start gap-3 px-4 py-3 text-left sm:px-5";
  const interactiveClass =
    "transition hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-cyan";
  if (onOpen) {
    return (
      <button
        type="button"
        onClick={onOpen}
        className={cn(rowClass, interactiveClass)}
      >
        {content}
        <ChevronRight
          className="text-fog mt-0.5 size-4 shrink-0"
          aria-hidden="true"
        />
      </button>
    );
  }
  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className={cn(rowClass, interactiveClass)}
      >
        {content}
        <ExternalLink
          className="text-fog mt-1 size-3.5 shrink-0"
          aria-hidden="true"
        />
      </a>
    );
  }
  return <div className={rowClass}>{content}</div>;
}

/** Reads the opening line of a comment without its markup. */
function commentExcerpt(body: string) {
  const words = protectCodeEntities(body)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`>|]+|(?<!&)#+/g, "");
  const text = decodeEntities(words).replace(/\s+/g, " ").trim();
  return text.length > 160 ? `${text.slice(0, 159).trimEnd()}…` : text;
}

/** Reports a finding of ReviewDuck's own AI review. */
function FindingRow({
  finding,
  onOpen,
}: {
  finding: DeepReviewFinding;
  onOpen: (finding: DeepReviewFinding) => void;
}) {
  return (
    <AttentionRow
      icon={<FindingSeverityBadge severity={finding.severity} />}
      title={
        finding.contentAvailable
          ? finding.title
          : "This finding could not be decrypted"
      }
      detail={
        finding.path && (
          <>
            <span className="font-mono">
              {finding.path}
              {finding.startLine !== null && `:${finding.startLine}`}
            </span>
            {finding.earlierRevision && " · From an earlier revision"}
          </>
        )
      }
      onOpen={() => onOpen(finding)}
    />
  );
}

/** Reports an open conversation, with the severity a review bot gave it. */
function ThreadRow({
  onOpen,
  thread,
}: {
  onOpen: (thread: ProviderDiscussionThread) => void;
  thread: ProviderDiscussionThread;
}) {
  const [first] = thread.comments;
  const finding = threadBotFinding(thread);
  const author = finding?.bot ?? first?.author;
  return (
    <AttentionRow
      icon={
        finding?.severity ? (
          <FindingSeverityBadge severity={finding.severity} />
        ) : (
          <MessageSquareText className="text-cyan size-4" />
        )
      }
      title={
        finding?.title ||
        commentExcerpt(first?.body ?? "") ||
        "Open conversation"
      }
      detail={
        <>
          {author && `${author} · `}
          <span className="font-mono">
            {thread.path}:{thread.line}
          </span>
        </>
      }
      onOpen={thread.unitId ? () => onOpen(thread) : undefined}
      href={thread.webUrl}
    />
  );
}

/** Says why the AI review leaves something unread, and what to do about it. */
const AI_REVIEW_GAPS = {
  not_run: {
    title: "AI has not reviewed this revision",
    detail: "Start a review to add its findings here",
  },
  incomplete: {
    title: "The AI review did not cover every file",
    detail: "Open it to see which files are missing",
  },
  skipped: {
    title: "The AI review had no file to read",
    detail: "Every changed file was left out of it",
  },
} as const;

/** Reports the AI review when the reader could mistake silence for a pass. */
function AiReviewRow({
  onOpen,
  state,
}: {
  onOpen: () => void;
  state: OverviewAiReview;
}) {
  if (state === "running") {
    return (
      <AttentionRow
        icon={<LoaderCircle className="text-violet size-4 animate-spin" />}
        title="AI review is running"
        detail="Findings appear here once they are checked"
        onOpen={onOpen}
      />
    );
  }
  if (state === "finished" || state === "unavailable") return null;
  return (
    <AttentionRow
      icon={<Sparkles className="text-violet size-4" />}
      title={AI_REVIEW_GAPS[state].title}
      detail={AI_REVIEW_GAPS[state].detail}
      onOpen={onOpen}
    />
  );
}

/** Lists what stands between this pull request and a safe merge. */
function AttentionCard({
  aiReview,
  changedSinceSignOff,
  conversationsError,
  conversationsLoaded,
  findings,
  lifecycle,
  lifecycleError,
  lifecycleLoading,
  onOpenAiReview,
  onOpenFinding,
  onOpenThread,
  onReviewChanged,
  threads,
  webUrl,
}: {
  aiReview: OverviewAiReview;
  changedSinceSignOff: number;
  conversationsError?: string;
  conversationsLoaded: boolean;
  findings: readonly DeepReviewFinding[];
  lifecycle?: ProviderLifecycle;
  lifecycleError?: string;
  lifecycleLoading: boolean;
  onOpenAiReview: () => void;
  onOpenFinding: (finding: DeepReviewFinding) => void;
  onOpenThread: (thread: ProviderDiscussionThread) => void;
  onReviewChanged: () => void;
  threads: readonly ProviderDiscussionThread[];
  webUrl: string;
}) {
  const ended = pullRequestEnded(lifecycle?.pullRequestState);
  const mergeBlock =
    !ended &&
    lifecycle?.mergeBlockedFix &&
    REPORTED_MERGE_BLOCKS.has(lifecycle.mergeBlockedFix)
      ? lifecycle.mergeBlockedReason
      : undefined;
  const failedChecks = ended
    ? []
    : (lifecycle?.checks.filter(({ state }) => state === "failure") ?? []);
  const checksWithheld = !ended && lifecycle?.checksUnavailable === true;
  const count =
    (mergeBlock ? 1 : 0) +
    failedChecks.length +
    findings.length +
    threads.length +
    (changedSinceSignOff > 0 ? 1 : 0);

  const problems = [
    ...findings.map((finding) => ({
      finding,
      thread: undefined,
      severity: finding.severity as string | undefined,
    })),
    ...threads.map((thread) => ({
      finding: undefined,
      thread,
      severity: threadBotFinding(thread)?.severity,
    })),
  ].sort(
    (left, right) => severityRank(left.severity) - severityRank(right.severity),
  );

  const allRead =
    lifecycle !== undefined &&
    !checksWithheld &&
    !lifecycleError &&
    conversationsLoaded &&
    !conversationsError;

  return (
    <section className={cardClass} aria-label="Needs your attention">
      <CardHeading count={count}>Needs your attention</CardHeading>
      <div className="divide-y divide-line border-t border-line">
        {mergeBlock && (
          <AttentionRow
            icon={<GitPullRequestClosed className="text-coral size-4" />}
            title="The merge is blocked"
            detail={mergeBlock}
          />
        )}
        {failedChecks.map((check) => (
          <AttentionRow
            key={check.id}
            icon={<CircleX className="text-coral size-4" />}
            title={`${check.name} failed`}
            detail={
              check.description ??
              (check.required ? "Required before merging" : undefined)
            }
            href={check.webUrl}
          />
        ))}
        {changedSinceSignOff > 0 && (
          <AttentionRow
            icon={
              <History className="size-4 text-amber-700 dark:text-amber-200" />
            }
            title={`${countLabel(changedSinceSignOff, "unit")} changed since you signed off`}
            detail="Your earlier sign-off no longer covers this code"
            onOpen={onReviewChanged}
          />
        )}
        {problems.map((problem) =>
          problem.finding ? (
            <FindingRow
              key={problem.finding.id}
              finding={problem.finding}
              onOpen={onOpenFinding}
            />
          ) : (
            <ThreadRow
              key={problem.thread.externalId}
              onOpen={onOpenThread}
              thread={problem.thread}
            />
          ),
        )}
        <AiReviewRow state={aiReview} onOpen={onOpenAiReview} />
        {lifecycleError ? (
          <AttentionRow
            icon={<CircleX className="text-fog size-4" />}
            title="Checks and merge status could not be read"
            detail={lifecycleError}
          />
        ) : (
          lifecycleLoading &&
          !lifecycle && (
            <AttentionRow
              icon={<LoaderCircle className="text-fog size-4 animate-spin" />}
              title="Reading checks and merge status"
            />
          )
        )}
        {checksWithheld && !lifecycleError && (
          <AttentionRow
            icon={<CircleX className="text-fog size-4" />}
            title="Some checks could not be read"
            detail="Open the pull request to see all of them"
            href={webUrl}
          />
        )}
        {conversationsError && (
          <AttentionRow
            icon={<CircleX className="text-fog size-4" />}
            title="Conversations could not be read"
            detail={conversationsError}
          />
        )}
        {allRead && count === 0 && (
          <AttentionRow
            icon={<CheckCheck className="text-success size-4" />}
            title="No failing checks, conflicts or open conversations"
          />
        )}
      </div>
    </section>
  );
}

/** Lists the concepts of the change in the order they are best read. */
function ConceptCard({
  concepts,
  onOpenConcept,
}: {
  concepts: readonly {
    concept: Concept;
    status: Concept["status"];
  }[];
  onOpenConcept: (conceptId: string) => void;
}) {
  return (
    <section className={cardClass} aria-label="What changed">
      <CardHeading count={concepts.length}>What changed</CardHeading>
      <ol className="m-0 list-none divide-y divide-line border-t border-line p-0">
        {concepts.map(({ concept, status }, index) => (
          <li key={concept.id}>
            <button
              type="button"
              onClick={() => onOpenConcept(concept.id)}
              className="flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-cyan sm:px-5"
            >
              <span className="text-fog grid size-5 shrink-0 place-items-center text-xs tabular-nums">
                {status === "signed_off" ? (
                  <CheckCheck
                    className="text-success size-4"
                    role="img"
                    aria-label="Signed off"
                  />
                ) : status === "waiting" ? (
                  <Clock3
                    className="text-cyan size-4"
                    role="img"
                    aria-label="Waiting for a response"
                  />
                ) : (
                  index + 1
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="text-cloud block text-xs leading-5 break-words">
                  {concept.title}
                </span>
                <span className="text-mist mt-0.5 block text-[11px] leading-4">
                  {countLabel(concept.changedLineCount, "changed line")} in{" "}
                  {countLabel(concept.fileCount, "file")}
                </span>
              </span>
              <ChevronRight
                className="text-fog size-4 shrink-0"
                aria-hidden="true"
              />
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}

/**
 * Shows the author's own account of the change.
 *
 * The body is provider Markdown and is rendered through the same allowlist as
 * every other untrusted provider text.
 */
function DescriptionCard({
  onOpenImage,
  pullRequest,
}: {
  onOpenImage: (image: { src: string; alt: string }) => void;
  pullRequest: PullRequest;
}) {
  const description = pullRequest.description?.trim();
  const provider = providerLabel(pullRequest.provider);
  return (
    <section className={cardClass} aria-label="Description">
      <CardHeading>Description</CardHeading>
      <div className="border-t border-line px-4 py-4 sm:px-5">
        {description ? (
          <ProviderCommentBody
            body={description}
            className="max-w-none"
            imageMode="preview"
            imageBaseUrl={pullRequest.webUrl}
            onOpenImage={onOpenImage}
          />
        ) : (
          <p className="text-mist text-xs leading-5">
            This pull request has no description on {provider}.
          </p>
        )}
      </div>
    </section>
  );
}

/** Orients the reviewer in a pull request: its risk, its open ends, its parts. */
export function ReviewOverview({
  aiReview,
  changedSinceSignOff,
  concepts,
  conversationsError,
  conversationsLoaded,
  dialogOpen,
  files,
  findings,
  lifecycle,
  lifecycleError,
  lifecycleLoading,
  onClose,
  onContinue,
  onOpenAiReview,
  onOpenConcept,
  onOpenFinding,
  onOpenThread,
  onReviewChanged,
  pullRequest,
  risk,
  started,
  threads,
}: {
  aiReview: OverviewAiReview;
  changedSinceSignOff: number;
  concepts: readonly { concept: Concept; status: Concept["status"] }[];
  conversationsError?: string;
  /** Whether the open conversations are known, so that none means none. */
  conversationsLoaded: boolean;
  /** A dialog above the overview owns Escape until it closes. */
  dialogOpen: boolean;
  files: readonly ReviewFileEntry[];
  findings: readonly DeepReviewFinding[];
  lifecycle?: ProviderLifecycle;
  lifecycleError?: string;
  lifecycleLoading: boolean;
  /** Dismisses the overview, back to whatever it was opened from. */
  onClose: () => void;
  /** Goes on to the code. */
  onContinue: () => void;
  onOpenAiReview: () => void;
  onOpenConcept: (conceptId: string) => void;
  onOpenFinding: (finding: DeepReviewFinding) => void;
  onOpenThread: (thread: ProviderDiscussionThread) => void;
  onReviewChanged: () => void;
  pullRequest: PullRequest;
  risk: MergeRisk;
  /** Whether the reviewer has signed anything off yet. */
  started: boolean;
  threads: readonly ProviderDiscussionThread[];
}) {
  const [image, setImage] = useState<{ src: string; alt: string }>();
  const { dialogRef, initialFocusRef } = useReviewDialogFocus({ trap: false });
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const provider = providerLabel(pullRequest.provider);
  const escapeOwnedAbove = dialogOpen || image !== undefined;

  useEffect(() => {
    if (escapeOwnedAbove) return;
    /** Returns to the page underneath. */
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    }
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [escapeOwnedAbove, onClose]);

  return (
    <div className="bg-code absolute inset-0 z-30 flex min-h-0 flex-col font-sans">
      <section
        ref={dialogRef}
        aria-labelledby="review-overview-title"
        tabIndex={-1}
        className="flex min-h-0 flex-1 flex-col outline-none"
      >
        <div className="@container flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
          <div className="grid flex-1 content-start gap-5 px-4 py-5 sm:px-6 sm:py-6 lg:px-8 @4xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] @4xl:grid-rows-[auto_1fr] @4xl:items-start @4xl:gap-x-6">
            <div className="min-w-0">
              <h2
                id="review-overview-title"
                className={cn(
                  "font-editorial text-3xl font-medium tracking-[-.035em] sm:text-4xl",
                  RISK_COPY[risk.level].tone,
                )}
              >
                {RISK_COPY[risk.level].title}
              </h2>
              {risk.reasons.length > 0 ? (
                <ul className="mt-4 grid list-none gap-x-6 gap-y-3 p-0 @xl:grid-cols-2">
                  {risk.reasons.map((reason) => (
                    <li
                      key={reason.title}
                      className={cn(
                        "min-w-0 border-l-2 pl-3",
                        reason.level === "high"
                          ? "border-coral"
                          : "border-amber-500/70 dark:border-amber-300/60",
                      )}
                    >
                      <span className="text-cloud block text-xs leading-5 font-medium">
                        {reason.title}
                      </span>
                      <span className="text-mist block text-[11px] leading-4 break-words">
                        {reason.detail}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-mist mt-3 max-w-prose text-sm leading-6">
                  A small change that stays away from sensitive files
                  {aiReview === "finished"
                    ? ", and the AI review found nothing serious."
                    : "."}
                </p>
              )}
            </div>
            {/* What needs a decision comes right after the risk on a phone, and
                  beside the change itself where there is room for both. */}
            <div className="min-w-0 @4xl:col-start-2 @4xl:row-span-2 @4xl:row-start-1 @4xl:pt-2">
              <p className="text-mist flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
                <span className="text-cloud">{pullRequest.authorLogin}</span>
                <span
                  role="img"
                  aria-label={`${pullRequest.sourceBranch} into ${pullRequest.targetBranch}`}
                  className="inline-flex min-w-0 items-center gap-1.5 rounded-md border border-line bg-surface-subtle px-2 py-1 font-mono text-[11px]"
                >
                  <GitBranch
                    className="text-cyan size-3 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 break-all">
                    {pullRequest.sourceBranch}
                  </span>
                  <ArrowRight className="size-3 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-all">
                    {pullRequest.targetBranch}
                  </span>
                </span>
                <a
                  href={pullRequest.webUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-cyan inline-flex items-center gap-1.5 hover:underline"
                >
                  Open on {provider}
                  <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              </p>
              <p className="text-mist mt-4 mb-2 text-xs tabular-nums">
                {countLabel(files.length, "file")}
                <span className="text-addition ml-3">
                  +{additions.toLocaleString("en-US")}
                </span>
                <span className="text-coral ml-2">
                  −{deletions.toLocaleString("en-US")}
                </span>
              </p>
              <ReviewChangeComposition files={files} />
              <div className="mt-5">
                <AttentionCard
                  aiReview={aiReview}
                  changedSinceSignOff={changedSinceSignOff}
                  conversationsError={conversationsError}
                  conversationsLoaded={conversationsLoaded}
                  findings={findings}
                  lifecycle={lifecycle}
                  lifecycleError={lifecycleError}
                  lifecycleLoading={lifecycleLoading}
                  onOpenAiReview={onOpenAiReview}
                  onOpenFinding={onOpenFinding}
                  onOpenThread={onOpenThread}
                  onReviewChanged={onReviewChanged}
                  threads={threads}
                  webUrl={pullRequest.webUrl}
                />
              </div>
            </div>
            <div className="grid min-w-0 gap-4">
              <DescriptionCard
                pullRequest={pullRequest}
                onOpenImage={setImage}
              />
              <ConceptCard concepts={concepts} onOpenConcept={onOpenConcept} />
            </div>
          </div>
          {/* Inside the scrolling area, so that the arrow keys scroll it while
              this button holds the focus. */}
          <div className="sticky bottom-0 z-10 flex shrink-0 justify-end border-t border-line bg-panel px-4 py-3 sm:px-6 lg:px-8">
            <Button
              ref={initialFocusRef}
              type="button"
              className="w-full sm:w-auto"
              onClick={onContinue}
            >
              {started ? "Continue reviewing" : "Start reviewing"}
              <ArrowRight className="size-4" />
              <ShortcutHint
                shortcut={reviewShortcuts.overview}
                className="hidden sm:inline-flex"
              />
            </Button>
          </div>
        </div>
      </section>
      {image && (
        <DiscussionImageViewer
          image={image}
          onClose={() => setImage(undefined)}
        />
      )}
    </div>
  );
}
