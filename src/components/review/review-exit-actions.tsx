"use client";

import { ArrowRight, GitPullRequest, LoaderCircle } from "lucide-react";
import type { Ref } from "react";
import { ShortcutHint } from "~/components/command-center";
import { usePendingNavigation } from "~/components/navigation-progress";
import { Button } from "~/components/ui/button";
import type { KeyboardShortcut } from "~/lib/keyboard-shortcuts";

interface ReviewExitActionsProps {
  dashboardShortcut: KeyboardShortcut;
  dismissButtonRef?: Ref<HTMLButtonElement>;
  dismissLabel: string;
  dismissShortcut: KeyboardShortcut;
  nextReviewShortcut: KeyboardShortcut;
  onDashboard: () => void;
  onDismiss: () => void;
  onNextReview?: () => void;
  queueLoading?: boolean;
}

/** Renders the shared navigation actions for a completed review state. */
export function ReviewExitActions({
  dashboardShortcut,
  dismissButtonRef,
  dismissLabel,
  dismissShortcut,
  nextReviewShortcut,
  onDashboard,
  onDismiss,
  onNextReview,
  queueLoading = false,
}: ReviewExitActionsProps) {
  const { pending: navigationPending } = usePendingNavigation();

  return (
    // Phones keep the forward action on its own row and put the two
    // secondary actions side by side, rather than stacking three rows.
    <div className="grid w-full grid-cols-[minmax(0,1fr)_auto] gap-2 sm:flex sm:items-center">
      <Button
        ref={dismissButtonRef}
        type="button"
        variant="ghost"
        className="min-w-0 px-3 sm:mr-auto sm:px-5"
        onClick={onDismiss}
      >
        <span className="truncate">{dismissLabel}</span>
        <ShortcutHint
          shortcut={dismissShortcut}
          className="hidden sm:inline-flex"
        />
      </Button>
      <Button
        type="button"
        variant="secondary"
        className="min-w-0 px-3 sm:px-5"
        loading={navigationPending}
        onClick={onDashboard}
      >
        {!navigationPending && <GitPullRequest className="size-4" />}
        Pull requests
        <ShortcutHint
          shortcut={dashboardShortcut}
          className="hidden sm:inline-flex"
        />
      </Button>
      {onNextReview ? (
        <Button
          type="button"
          className="col-span-2 -order-1 sm:order-none"
          loading={navigationPending}
          onClick={onNextReview}
        >
          Review next PR
          {!navigationPending && <ArrowRight className="size-4" />}
          <ShortcutHint
            shortcut={nextReviewShortcut}
            className="hidden sm:inline-flex"
          />
        </Button>
      ) : queueLoading ? (
        <Button
          type="button"
          className="col-span-2 -order-1 sm:order-none"
          disabled
        >
          <LoaderCircle className="size-4 animate-spin" />
          Checking review queue…
        </Button>
      ) : null}
    </div>
  );
}
