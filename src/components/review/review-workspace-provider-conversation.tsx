"use client";

import {
  Check,
  ChevronRight,
  CircleCheck,
  CircleDot,
  Copy,
  ExternalLink,
  LoaderCircle,
  MessageSquareText,
  Pencil,
  Send,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ShortcutHint } from "~/components/command-center";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { ConfirmationDialog } from "~/components/ui/confirmation-dialog";
import {
  type AiFixPromptPullRequest,
  discussionFixPrompt,
} from "~/lib/ai-fix-prompt";
import {
  browserDraftStorage,
  readCommentDraft,
  writeCommentDraft,
} from "~/lib/comment-drafts";
import { providerLabel } from "~/lib/provider-labels";
import { botFindingLabel, threadBotFinding } from "~/lib/review-bots";
import { reviewShortcuts } from "~/lib/review-shortcuts";
import { cn } from "~/lib/utils";
import type { RouterOutputs } from "~/trpc/react";
import {
  CommentImageTextarea,
  type UploadCommentImage,
} from "./comment-image-textarea";
import { CopyAiFixPromptButton } from "./copy-ai-fix-prompt-button";
import { FindingSeverityBadge } from "./finding-severity-badge";
import { INLINE_CODE_CARD_INSET } from "./review-workspace-constants";
import { ProviderCommentBody } from "./review-workspace-markdown";

type ProviderConversationThread =
  RouterOutputs["review"]["providerConversations"]["threads"][number];

/** Gives a provider thread a stable in-workspace navigation anchor. */
export function providerConversationElementId(threadExternalId: string) {
  return `provider-conversation-${encodeURIComponent(threadExternalId)}`;
}

/** Returns the provider pull-request page, falling back to its repository. */
export function reviewProviderWebUrl(input: {
  repositoryWebUrl: string;
  webUrl?: string | null;
}) {
  const pullRequestUrl = input.webUrl?.trim();
  return pullRequestUrl || input.repositoryWebUrl;
}

/**
 * Copies the provider URL from the review title without leaving the review.
 *
 * The full URL is easy to miss in a truncated title line, and opening the
 * provider just to copy it is the expensive part. A check replaces the icon
 * once the clipboard has it, so the click does not need a toast to confirm.
 */
export function CopyRepositoryUrlButton({
  kind = "repository",
  url,
}: {
  kind?: "pull-request" | "repository";
  url: string;
}) {
  const [copied, setCopied] = useState(false);
  const copyLabel =
    kind === "pull-request" ? "Copy pull request URL" : "Copy repository URL";
  const copiedLabel =
    kind === "pull-request"
      ? "Pull request URL copied"
      : "Repository URL copied";
  const copyError =
    kind === "pull-request"
      ? "Could not copy the pull request URL"
      : "Could not copy the repository URL";

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  /** Puts the provider URL on the clipboard. */
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      toast.error(copyError);
    }
  }

  return (
    <button
      type="button"
      aria-label={copied ? copiedLabel : copyLabel}
      title={copied ? "Copied" : copyLabel}
      onClick={() => void copy()}
      className="text-fog hover:text-mist grid size-5 shrink-0 place-items-center rounded transition hover:bg-surface-subtle"
    >
      {copied ? (
        <Check className="size-3" aria-hidden="true" />
      ) : (
        <Copy className="size-3" aria-hidden="true" />
      )}
    </button>
  );
}

/** Formats a provider comment timestamp for the review conversation. */
function conversationTimestamp(value: string) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

/** The conversation actions a reviewer may take without leaving ReviewDuck. */
export interface ProviderConversationActions {
  onDeleteComment: (commentExternalId: string) => Promise<unknown>;
  onDeleteThread: () => Promise<unknown>;
  onEditComment: (commentExternalId: string, body: string) => Promise<unknown>;
  onReply: (body: string) => Promise<unknown>;
  onResolve: (resolved: boolean) => Promise<unknown>;
}

/** Renders the provider conversation interface. */
export function ProviderConversation({
  className,
  managing = false,
  newSince,
  onDeleteComment,
  onDeleteThread,
  onEditComment,
  onReply,
  onUploadImage,
  onResolve,
  pullRequest,
  revealed = false,
  replying,
  thread,
  publishedByReviewDuck,
}: ProviderConversationActions & {
  onUploadImage?: UploadCommentImage;
  className?: string;
  managing?: boolean;
  /** Marks comments after this moment as the activity a wait was paused for. */
  newSince?: Date | null;
  pullRequest: AiFixPromptPullRequest;
  /** Opens and highlights a conversation selected from PR-wide discussions. */
  revealed?: boolean;
  replying: boolean;
  thread: ProviderConversationThread;
  publishedByReviewDuck: boolean;
}) {
  const provider = pullRequest.provider;
  /** Reports whether one comment arrived after the reviewer began waiting. */
  const isNewComment = (createdAt: string) =>
    Boolean(newSince && new Date(createdAt) > newSince);
  // A resolved conversation normally starts collapsed, but the one a wait was
  // paused for holds the answer the reviewer came back to read.
  const hasNewComments = thread.comments.some(({ createdAt }) =>
    isNewComment(createdAt),
  );
  const [activeUploads, setActiveUploads] = useState(0);
  const uploading = activeUploads > 0;
  const trackUpload = useCallback((active: boolean) => {
    setActiveUploads((count) => Math.max(0, count + (active ? 1 : -1)));
  }, []);
  const [expanded, setExpanded] = useState(
    thread.status !== "resolved" || hasNewComments,
  );
  const replyDraftLocation = {
    pullRequest: pullRequest.webUrl,
    threadExternalId: thread.externalId,
  };
  const [replyOpen, setReplyOpen] = useState(false);
  // A reply survives collapsing, leaving the file and reloading until it is
  // posted or emptied.
  const [replyBody, setReplyBody] = useState(() =>
    readCommentDraft(browserDraftStorage(), replyDraftLocation),
  );
  /** Keeps the reply text and its saved draft in step. */
  function changeReplyBody(value: string) {
    setReplyBody(value);
    writeCommentDraft(browserDraftStorage(), replyDraftLocation, value);
  }
  const [editing, setEditing] = useState<string>();
  const [editBody, setEditBody] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState<
    { kind: "thread" } | { kind: "comment"; externalId: string }
  >();
  const replyInputRef = useRef<HTMLTextAreaElement>(null);
  const editInputRef = useRef<HTMLTextAreaElement>(null);
  // `managing` only reaches this component on the render after a mutation
  // starts, so a second activation in the same frame would send twice.
  const inFlight = useRef(false);
  const [resolving, setResolving] = useState(false);
  const resolved = thread.status === "resolved";
  const finding = threadBotFinding(thread);
  // Deleting a conversation takes every comment in it, so one belonging to
  // someone else puts the whole conversation out of this reviewer's reach.
  const holdsAnotherReviewersComment = thread.comments.some(
    ({ publishedByAnotherReviewer }) => publishedByAnotherReviewer,
  );

  useEffect(() => {
    if (replyOpen) replyInputRef.current?.focus();
  }, [replyOpen]);

  useEffect(() => {
    if (editing) editInputRef.current?.focus();
  }, [editing]);

  useEffect(() => {
    setExpanded(thread.status !== "resolved" || hasNewComments);
    setReplyOpen(false);
  }, [thread.status, hasNewComments]);

  useEffect(() => {
    if (revealed) setExpanded(true);
  }, [revealed]);

  /**
   * Publishes the draft, reopening a resolved conversation when asked.
   *
   * A reply on a resolved thread is almost always a continuation, so reopen
   * is the default path. The draft stays if the provider rejects the reply;
   * a failed reopen still leaves the published comment in place.
   */
  async function submitReply(reopen: boolean) {
    const body = replyBody.trim();
    if (uploading || !body || replying || inFlight.current) return;
    inFlight.current = true;
    try {
      await onReply(body);
      changeReplyBody("");
      setReplyOpen(false);
      if (reopen) {
        setResolving(true);
        await onResolve(false);
      }
    } catch {
      // The mutation owns the user-facing error. A rejected reply keeps the
      // draft; a rejected reopen still leaves the published comment in place.
    } finally {
      inFlight.current = false;
      setResolving(false);
    }
  }

  /** Saves an edited comment, keeping the draft open if the provider says no. */
  async function submitEdit(commentExternalId: string) {
    const body = editBody.trim();
    if (uploading || !body || managing || inFlight.current) return;
    inFlight.current = true;
    try {
      await onEditComment(commentExternalId, body);
      setEditing(undefined);
      setEditBody("");
    } catch {
      // The mutation owns the user-facing error; retain the draft for retry.
    } finally {
      inFlight.current = false;
    }
  }

  /** Resolves or reopens the conversation, leaving the error to the mutation. */
  async function submitResolution(resolve: boolean) {
    if (uploading || managing || inFlight.current) return;
    inFlight.current = true;
    setResolving(true);
    try {
      await onResolve(resolve);
    } catch {
      // The mutation owns the user-facing error, and the header keeps showing
      // the resolution the provider still reports.
    } finally {
      inFlight.current = false;
      setResolving(false);
    }
  }

  /** Carries out the deletion the reviewer just confirmed. */
  async function confirmDelete() {
    const target = confirmingDelete;
    if (uploading || !target || managing || inFlight.current) return;
    inFlight.current = true;
    try {
      await (target.kind === "thread"
        ? onDeleteThread()
        : onDeleteComment(target.externalId));
      setConfirmingDelete(undefined);
    } catch {
      // The mutation owns the user-facing error; the dialog stays for a retry.
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <article
      id={providerConversationElementId(thread.externalId)}
      className={cn(
        INLINE_CODE_CARD_INSET,
        "border-cyan/20 bg-panel my-2 overflow-hidden rounded-xl border font-sans shadow-lg transition-[border-color,box-shadow] duration-300",
        revealed &&
          "border-cyan/70 shadow-[0_0_0_2px_color-mix(in_srgb,var(--app-cyan)_18%,transparent),0_16px_40px_var(--app-shadow)]",
        className,
      )}
      tabIndex={-1}
    >
      <header
        className={cn(
          "bg-cyan/[.035] flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 py-2",
          expanded && "border-b border-line",
        )}
      >
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={`${expanded ? "Collapse" : "Expand"} ${providerLabel(provider)} conversation${finding ? `, ${botFindingLabel(finding)}` : ""}`}
          onClick={() => setExpanded((value) => !value)}
          className="flex min-h-8 min-w-0 flex-[1_1_12rem] items-center gap-2 text-left"
        >
          <ChevronRight
            className={cn(
              "text-cyan size-3.5 shrink-0 transition-transform",
              expanded && "rotate-90",
            )}
          />
          <MessageSquareText className="text-cyan size-3.5 shrink-0" />
          <span className="text-cloud truncate text-[10px] font-medium">
            {finding?.bot ?? `${providerLabel(provider)} conversation`}
          </span>
          {finding?.severity && (
            <FindingSeverityBadge severity={finding.severity} />
          )}
          {publishedByReviewDuck && (
            <Badge className="border-cyan/20 bg-cyan/8 text-cyan">
              Posted here
            </Badge>
          )}
          {thread.status === "resolved" && (
            <Badge className="border-lime/20 bg-lime/8 text-lime">
              Resolved
            </Badge>
          )}
        </button>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled={uploading || managing}
            aria-label={
              resolved
                ? "Reopen this conversation"
                : "Resolve this conversation"
            }
            title={
              resolved
                ? `Reopen this conversation on ${providerLabel(provider)}`
                : `Resolve this conversation on ${providerLabel(provider)}`
            }
            onClick={() => void submitResolution(!resolved)}
            className={cn(
              "flex h-8 items-center gap-1 rounded-md px-2 text-[10px] transition disabled:opacity-50 pointer-coarse:h-11",
              resolved
                ? "text-mist hover:text-cloud hover:bg-surface-subtle"
                : "text-lime hover:bg-lime/10",
            )}
          >
            {resolving ? (
              <LoaderCircle className="size-3.5 animate-spin" />
            ) : resolved ? (
              <CircleDot className="size-3.5" />
            ) : (
              <CircleCheck className="size-3.5" />
            )}
            <span>
              {resolving
                ? resolved
                  ? "Reopening…"
                  : "Resolving…"
                : resolved
                  ? "Reopen"
                  : "Resolve"}
            </span>
          </button>
          {!resolved && (
            <CopyAiFixPromptButton
              subject="this conversation"
              prompt={() => discussionFixPrompt(pullRequest, thread)}
              className="size-8 pointer-coarse:size-11"
            />
          )}
          <button
            type="button"
            disabled={uploading || managing || holdsAnotherReviewersComment}
            aria-label="Delete this conversation"
            title={
              holdsAnotherReviewersComment
                ? "Another reviewer published a comment in this conversation"
                : `Delete this conversation on ${providerLabel(provider)}`
            }
            onClick={() => setConfirmingDelete({ kind: "thread" })}
            className="text-mist grid size-8 place-items-center rounded-md transition hover:bg-red-500/10 hover:text-red-500 disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:size-11"
          >
            <Trash2 className="size-3.5" />
          </button>
          {thread.webUrl && (
            <a
              href={thread.webUrl}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open this conversation on ${providerLabel(provider)}`}
              className="text-mist hover:text-cloud grid size-8 place-items-center rounded-md transition hover:bg-surface-subtle pointer-coarse:size-11"
            >
              <ExternalLink className="size-3.5" />
            </a>
          )}
        </div>
      </header>
      {expanded && (
        <>
          <div className="divide-y divide-line">
            {thread.comments.map((comment, index) => (
              <div
                key={comment.externalId}
                className={cn(
                  "group/comment px-4 py-4 sm:px-5",
                  index > 0 && "bg-surface-subtle/45 sm:pl-8",
                )}
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="bg-cyan/10 text-cyan grid size-6 shrink-0 place-items-center rounded-full text-[9px] font-semibold uppercase">
                    {comment.author.slice(0, 1)}
                  </span>
                  {/* The row wraps before the name truncates, so the
                      timestamp and badges move down rather than the author
                      disappearing behind them. */}
                  <span className="text-cloud min-w-0 max-w-full truncate text-[11px] font-medium">
                    {comment.author}
                  </span>
                  <time
                    dateTime={comment.createdAt}
                    className="text-fog shrink-0 text-[10px]"
                  >
                    {conversationTimestamp(comment.createdAt)}
                  </time>
                  {index > 0 && (
                    <span className="text-cyan text-[8px] font-semibold tracking-wider uppercase">
                      Reply
                    </span>
                  )}
                  {isNewComment(comment.createdAt) && (
                    <span className="border-lime/25 bg-lime/10 text-lime rounded-full border px-1.5 py-px text-[8px] font-semibold tracking-wider uppercase">
                      New
                    </span>
                  )}
                  {/* One workspace connection speaks for every member, so
                      the provider would allow this and only ReviewDuck knows
                      whose words they are. A control the reviewer may not use
                      is not offered at all. */}
                  {!comment.publishedByAnotherReviewer && (
                    // Pointers that can hover reveal the controls on hover or
                    // focus. Touch has no hover, so the controls stay shown.
                    <span className="ml-auto flex shrink-0 items-center gap-1 transition-opacity pointer-fine:opacity-0 pointer-fine:group-hover/comment:opacity-100 pointer-fine:focus-within:opacity-100">
                      <button
                        type="button"
                        disabled={uploading || managing}
                        aria-label={`Edit the comment by ${comment.author}`}
                        title="Edit this comment"
                        onClick={() => {
                          setEditing(comment.externalId);
                          setEditBody(comment.body);
                        }}
                        className="text-mist hover:text-cyan grid size-8 place-items-center rounded-md transition hover:bg-surface-subtle disabled:opacity-50 pointer-coarse:size-11"
                      >
                        <Pencil className="size-3" />
                      </button>
                      <button
                        type="button"
                        disabled={uploading || managing}
                        aria-label={`Delete the comment by ${comment.author}`}
                        title="Delete this comment"
                        onClick={() =>
                          setConfirmingDelete({
                            kind: "comment",
                            externalId: comment.externalId,
                          })
                        }
                        className="text-mist grid size-8 place-items-center rounded-md transition hover:bg-red-500/10 hover:text-red-500 disabled:opacity-50 pointer-coarse:size-11"
                      >
                        <Trash2 className="size-3" />
                      </button>
                    </span>
                  )}
                </div>
                {editing === comment.externalId ? (
                  <div className="mt-2">
                    <CommentImageTextarea
                      disabled={managing}
                      ref={editInputRef}
                      aria-label={`Edit the comment by ${comment.author} on ${providerLabel(provider)}`}
                      value={editBody}
                      onUploadImage={onUploadImage}
                      onUploadingChange={trackUpload}
                      onValueChange={setEditBody}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setEditing(undefined);
                        } else if (
                          event.key === "Enter" &&
                          (event.metaKey || event.ctrlKey)
                        ) {
                          event.preventDefault();
                          void submitEdit(comment.externalId);
                        }
                      }}
                      rows={3}
                      className="bg-surface text-cloud focus:border-cyan/45 w-full resize-y rounded-lg border border-line px-3 py-2 text-xs leading-5 outline-none"
                    />
                    <div className="mt-2 flex items-center justify-end gap-2">
                      <span className="text-fog mr-auto flex items-center gap-1 text-[9px] pointer-coarse:hidden">
                        <ShortcutHint shortcut={reviewShortcuts.postComment} />
                        save · Esc cancels
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={uploading || managing}
                        onClick={() => setEditing(undefined)}
                      >
                        Cancel
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={
                          managing ||
                          uploading ||
                          !editBody.trim() ||
                          editBody.trim() === comment.body.trim()
                        }
                        onClick={() => void submitEdit(comment.externalId)}
                      >
                        {managing ? (
                          <LoaderCircle className="size-3 animate-spin" />
                        ) : (
                          <Check className="size-3" />
                        )}
                        Save
                      </Button>
                    </div>
                  </div>
                ) : (
                  <ProviderCommentBody body={comment.body} />
                )}
              </div>
            ))}
          </div>
          <footer className="border-t border-line bg-surface-subtle/25 px-4 py-3 sm:px-5">
            {replyOpen ? (
              <div>
                <div className="flex items-center justify-between gap-3">
                  <p className="text-cloud text-[11px] font-medium">
                    Reply on {providerLabel(provider)}
                  </p>
                </div>
                {resolved && (
                  <p className="border-lime/20 bg-lime/8 text-lime mt-2 flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[10px] leading-4">
                    <CircleCheck
                      className="size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    This conversation is resolved. Posting a reply reopens it.
                  </p>
                )}
                <CommentImageTextarea
                  disabled={replying || managing}
                  ref={replyInputRef}
                  value={replyBody}
                  onUploadImage={onUploadImage}
                  onUploadingChange={trackUpload}
                  onValueChange={changeReplyBody}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setReplyOpen(false);
                      return;
                    }
                    if (
                      event.key !== "Enter" ||
                      !(event.metaKey || event.ctrlKey)
                    ) {
                      return;
                    }
                    event.preventDefault();
                    void submitReply(resolved && !event.shiftKey);
                  }}
                  placeholder="Continue this conversation…"
                  rows={3}
                  className="bg-surface text-cloud focus:border-cyan/45 mt-2 w-full resize-y rounded-lg border border-line px-3 py-2 text-xs leading-5 outline-none"
                />
                <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="text-fog flex flex-wrap items-center gap-x-2 gap-y-1 text-[9px] leading-4 pointer-coarse:hidden">
                    <span className="flex items-center gap-1">
                      <ShortcutHint shortcut={reviewShortcuts.postComment} />
                      {resolved ? "post and reopen" : "post"}
                    </span>
                    {resolved && (
                      <span className="flex items-center gap-1">
                        <ShortcutHint
                          shortcut={reviewShortcuts.postCommentKeepResolved}
                        />
                        keep resolved
                      </span>
                    )}
                    <span>
                      {replyBody.trim()
                        ? "· Esc closes and keeps the draft"
                        : "· Esc cancels"}
                    </span>
                  </div>
                  <div className="flex flex-wrap justify-end gap-2">
                    {replyBody.trim() && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={uploading || replying || managing}
                        onClick={() => {
                          changeReplyBody("");
                          setReplyOpen(false);
                        }}
                      >
                        Discard
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={uploading || replying || managing}
                      onClick={() => setReplyOpen(false)}
                    >
                      {replyBody.trim() ? "Close" : "Cancel"}
                    </Button>
                    {resolved && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={
                          uploading || !replyBody.trim() || replying || managing
                        }
                        aria-label="Keep resolved: post the reply without reopening this conversation"
                        onClick={() => void submitReply(false)}
                      >
                        Keep resolved
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant={resolved ? "primary" : "secondary"}
                      disabled={
                        uploading || !replyBody.trim() || replying || managing
                      }
                      aria-label={
                        resolved
                          ? "Post and reopen this conversation"
                          : undefined
                      }
                      onClick={() => void submitReply(resolved)}
                    >
                      {replying ? (
                        <LoaderCircle className="size-3 animate-spin" />
                      ) : (
                        <Send className="size-3" />
                      )}
                      {replying
                        ? "Posting…"
                        : resolved
                          ? "Post and reopen"
                          : "Reply"}
                    </Button>
                  </div>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setReplyOpen(true)}
                className="text-mist hover:text-cyan hover:bg-cyan/[.06] -mx-2 flex min-h-8 items-center gap-2 rounded-md px-2 text-[11px] font-medium transition pointer-coarse:min-h-11"
              >
                <MessageSquareText className="size-3.5" />
                {replyBody.trim()
                  ? "Continue your draft reply"
                  : `Reply on ${providerLabel(provider)}`}
              </button>
            )}
          </footer>
        </>
      )}
      {confirmingDelete && (
        <ConfirmationDialog
          confirmLabel="Delete"
          confirmVariant="danger"
          icon={<Trash2 className="text-coral size-5" />}
          title={
            confirmingDelete.kind === "thread"
              ? "Delete this conversation?"
              : "Delete this comment?"
          }
          description={
            confirmingDelete.kind === "thread"
              ? thread.comments.length === 1
                ? `This removes the comment from ${providerLabel(provider)}. It cannot be undone.`
                : `This removes all ${thread.comments.length} comments from ${providerLabel(provider)}. It cannot be undone.`
              : `This removes the comment from ${providerLabel(provider)}. It cannot be undone.`
          }
          pending={managing}
          pendingLabel={
            <>
              <LoaderCircle className="size-3 animate-spin" />
              Deleting…
            </>
          }
          onCancel={() => setConfirmingDelete(undefined)}
          onConfirm={() => void confirmDelete()}
        />
      )}
    </article>
  );
}

/** Checks whether syntax highlighting supports a language identifier. */
