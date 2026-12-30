"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RouterOutputs } from "~/trpc/react";

type ProviderConversations = RouterOutputs["review"]["providerConversations"];
type ProviderConversationThread = ProviderConversations["threads"][number];
type UnitDiscussion = RouterOutputs["review"]["unitDiscussion"];
type DiscussionComment = UnitDiscussion["comments"][number];

// Only three of the seven `ai_job_status` values are terminal. A deep-review
// parent sits in `waiting_for_provider` from `startAiJob` until seal-plan marks
// it running, so a predicate written as ["queued", "running"] reads a live
// fan-out as finished: polling stops and the run looks frozen.
const terminalAiJobStatuses = ["completed", "failed", "cancelled"];

/** Reports whether an AI job can still change state without a new request. */
export function aiJobActive(status: string | null | undefined) {
  return Boolean(status) && !terminalAiJobStatuses.includes(status ?? "");
}

/** Chooses the card top for file navigation and the exact unit otherwise. */
export function reviewCardPinTarget<T>(input: {
  card: T;
  pinToFileTop: boolean;
  unitLine?: T;
  unitStart?: T;
}) {
  if (input.pinToFileTop) return input.card;
  return input.unitStart ?? input.unitLine ?? input.card;
}

/** How long a revealed element is held in view while cards above it settle. */
export const REVEAL_SETTLE_MS = 600;
const REVEAL_GUTTER_PX = 12;

/**
 * Centers an element in the part of its scroll pane that sticky chrome
 * leaves visible, or aligns its top there when it is too tall to center.
 */
function scrollTargetIntoPane(
  target: HTMLElement,
  pane: HTMLElement,
  topInset: number,
) {
  const visible = pane.getBoundingClientRect();
  const element = target.getBoundingClientRect();
  const top = visible.top + topInset;
  const room = visible.bottom - top;
  const height = element.bottom - element.top;
  const offset =
    height + REVEAL_GUTTER_PX * 2 <= room
      ? (room - height) / 2
      : REVEAL_GUTTER_PX;
  pane.scrollTo({
    top: Math.max(0, pane.scrollTop + element.top - top - offset),
    behavior: "auto",
  });
}

/**
 * Brings an element into the visible part of its scroll pane and holds it
 * there while the layout above it settles.
 *
 * Cards above a conversation hydrate and grow after it mounts, which pushes
 * it back out of view. For a short window, any resize of the pane's children
 * scrolls the element back if its top has left the visible part of the pane.
 * The returned function ends that window early.
 */
export function revealInScrollPane(
  target: HTMLElement,
  pane: HTMLElement | null,
  topInset: () => number = () => 0,
  settleMs = REVEAL_SETTLE_MS,
) {
  if (!pane) {
    target.scrollIntoView({ behavior: "auto", block: "center" });
    return () => {};
  }
  scrollTargetIntoPane(target, pane, topInset());
  if (typeof ResizeObserver === "undefined") return () => {};
  const observer = new ResizeObserver(() => {
    const visible = pane.getBoundingClientRect();
    const top = target.getBoundingClientRect().top;
    if (top >= visible.top + topInset() && top < visible.bottom) return;
    scrollTargetIntoPane(target, pane, topInset());
  });
  for (const child of Array.from(pane.children)) observer.observe(child);
  const settle = window.setTimeout(() => observer.disconnect(), settleMs);
  return () => {
    observer.disconnect();
    window.clearTimeout(settle);
  };
}

/** Advances to a requested file after the sign-off state has committed. */
export function useReviewFileAdvance<File extends { path: string }>(
  files: readonly File[],
  selectFile: (file: File) => void,
) {
  const selectFileRef = useRef(selectFile);
  const [requestedPath, setRequestedPath] = useState<string>();

  useEffect(() => {
    selectFileRef.current = selectFile;
  }, [selectFile]);

  useEffect(() => {
    if (!requestedPath) return;
    setRequestedPath(undefined);
    const target = files.find(({ path }) => path === requestedPath);
    if (target) selectFileRef.current(target);
  }, [files, requestedPath]);

  return useCallback((path: string) => setRequestedPath(path), []);
}

/**
 * Reads each card's members from the current units, keeping the same array for
 * a card while none of its members changed.
 */
export function useFileCardMembers<Unit extends { id: string }>(
  cards: readonly { path: string; members: readonly Unit[] }[],
  unitsById: ReadonlyMap<string, Unit>,
) {
  const previous = useRef<ReadonlyMap<string, readonly Unit[]>>(new Map());
  const current = useMemo(() => {
    const membersByPath = new Map<string, readonly Unit[]>();
    for (const card of cards) {
      const members = card.members.map(
        (unit) => unitsById.get(unit.id) ?? unit,
      );
      const known = previous.current.get(card.path);
      membersByPath.set(
        card.path,
        known?.length === members.length &&
          known.every((unit, index) => unit === members[index])
          ? known
          : members,
      );
    }
    return membersByPath;
  }, [cards, unitsById]);
  useEffect(() => {
    previous.current = current;
  }, [current]);
  return current;
}

/** Conversations that belong on the file card currently in view. */
export function providerThreadsForVisibleUnits(
  threads: readonly ProviderConversationThread[] | undefined,
  visibleUnitIds: readonly string[],
) {
  if (!threads?.length || visibleUnitIds.length === 0) return [];
  const visible = new Set(visibleUnitIds);
  return threads.filter(
    (thread): thread is ProviderConversationThread & { unitId: string } =>
      thread.unitId !== null && visible.has(thread.unitId),
  );
}

/** Groups navigable conversations by file for clickable code preview markers. */
export function providerThreadsByPath(
  threads: readonly ProviderConversationThread[],
) {
  const byPath = new Map<string, ProviderConversationThread[]>();
  for (const thread of threads) {
    if (!thread.unitId) continue;
    const group = byPath.get(thread.path) ?? [];
    group.push(thread);
    byPath.set(thread.path, group);
  }
  return byPath;
}

/** Keeps a just-published conversation visible until the provider lists it. */
export function mergePendingProviderThreads(
  threads: readonly ProviderConversationThread[],
  pending: readonly ProviderConversationThread[],
) {
  if (pending.length === 0) return [...threads];
  const listed = new Set(threads.map(({ externalId }) => externalId));
  return [
    ...threads,
    ...pending.filter(({ externalId }) => !listed.has(externalId)),
  ];
}

/** Builds a local conversation from a comment the reviewer just published. */
export function pendingProviderThreadFromComment(
  comment: Pick<
    DiscussionComment,
    "body" | "line" | "providerExternalId" | "publishedAt" | "unitId"
  >,
  path: string,
): ProviderConversationThread | undefined {
  if (!comment.providerExternalId) return undefined;
  const createdAt =
    comment.publishedAt instanceof Date
      ? comment.publishedAt.toISOString()
      : (comment.publishedAt ?? new Date().toISOString());
  return {
    comments: [
      {
        author: "You",
        body: comment.body,
        createdAt,
        externalId: comment.providerExternalId,
        publishedByAnotherReviewer: false,
      },
    ],
    externalId: comment.providerExternalId,
    line: comment.line,
    path,
    side: "right",
    status: "open",
    unitId: comment.unitId,
    publishedThroughReviewDuck: true,
  };
}

/** Adds a published comment to a unit discussion without dropping the rest. */
export function withPublishedDiscussionComment(
  current: UnitDiscussion | undefined,
  comment: DiscussionComment,
) {
  if (!current) {
    return { comments: [comment], findings: [] };
  }
  if (current.comments.some(({ id }) => id === comment.id)) return current;
  return {
    ...current,
    comments: [...current.comments, comment],
  };
}

/** One conversation change a reviewer just asked the provider to make. */
export type ProviderThreadChange = { threadExternalId: string } & (
  | { kind: "resolution"; resolved: boolean }
  | { kind: "edit-comment"; commentExternalId: string; body: string }
  | { kind: "delete-comment"; commentExternalId: string }
  | { kind: "delete-thread" }
);

/**
 * Rewrites the provider conversations as the change in flight will leave them.
 *
 * Publishing a conversation change costs a live provider round trip and the
 * read that reconciles it costs a second one, so the reviewer would otherwise
 * face the old status long after the control stopped spinning. Every field
 * here is one the client already decided, which is what makes the guess exact
 * enough to show before the provider confirms it.
 */
export function reshapeProviderThreads(
  threads: ProviderConversationThread[],
  change: ProviderThreadChange,
): ProviderConversationThread[] {
  if (change.kind === "delete-thread") {
    return threads.filter(
      (thread) => thread.externalId !== change.threadExternalId,
    );
  }
  return threads.map((thread) => {
    if (thread.externalId !== change.threadExternalId) return thread;
    if (change.kind === "resolution") {
      return { ...thread, status: change.resolved ? "resolved" : "open" };
    }
    if (change.kind === "delete-comment") {
      return {
        ...thread,
        comments: thread.comments.filter(
          (comment) => comment.externalId !== change.commentExternalId,
        ),
      };
    }
    return {
      ...thread,
      comments: thread.comments.map((comment) =>
        comment.externalId === change.commentExternalId
          ? { ...comment, body: change.body }
          : comment,
      ),
    };
  });
}

/** Restores one failed optimistic change without disturbing sibling threads. */
export function restoreProviderThread(
  current: ProviderConversationThread[],
  previous: ProviderConversationThread[],
  threadExternalId: string,
): ProviderConversationThread[] {
  const previousIndex = previous.findIndex(
    (thread) => thread.externalId === threadExternalId,
  );
  const previousThread = previous[previousIndex];
  if (!previousThread) {
    return current.filter((thread) => thread.externalId !== threadExternalId);
  }
  const currentIndex = current.findIndex(
    (thread) => thread.externalId === threadExternalId,
  );
  if (currentIndex >= 0) {
    return current.map((thread, index) =>
      index === currentIndex ? previousThread : thread,
    );
  }
  const restored = [...current];
  restored.splice(Math.min(previousIndex, restored.length), 0, previousThread);
  return restored;
}

interface RefetchableQuery {
  refetch: () => unknown;
}

/** Pulls the review tree once the pull-request review reaches a terminal status. */
export function useTerminalReviewRefetch(
  status: string | null | undefined,
  queries: {
    aiUsage: RefetchableQuery;
    deepReview: RefetchableQuery;
    discussion: RefetchableQuery;
  },
) {
  // A query result is a new object on every render, so the effect hangs off the
  // observer-bound `refetch` methods instead: those keep their identity, and
  // depending on the results themselves refetches on every keystroke.
  const { refetch: refetchAiUsage } = queries.aiUsage;
  const { refetch: refetchDeepReview } = queries.deepReview;
  const { refetch: refetchDiscussion } = queries.discussion;
  useEffect(() => {
    // A failed or cancelled parent still owns coverage rows and whatever its
    // children surfaced before the run stopped, so every terminal status pulls
    // the tree once, not just `completed`.
    if (!status || aiJobActive(status)) return;
    void refetchDiscussion();
    void refetchAiUsage();
    void refetchDeepReview();
  }, [refetchAiUsage, refetchDeepReview, refetchDiscussion, status]);
}

interface PrefetchingRouter {
  prefetch: (href: string) => void;
}

/** Warms the router cache for the exits a finished review offers. */
export function useReviewExitPrefetch(
  router: PrefetchingRouter,
  destinations: { nextReviewId: string | undefined; reviewEnded: boolean },
) {
  const { nextReviewId, reviewEnded } = destinations;
  useEffect(() => {
    // The review page sits outside the shell, so no sidebar link has warmed
    // either destination, and both are one deliberate click away in the footer
    // and the completion panel once the review ends.
    if (!reviewEnded) return;
    router.prefetch("/pullrequests");
    if (nextReviewId) router.prefetch(`/review/${nextReviewId}`);
  }, [nextReviewId, reviewEnded, router]);
}
