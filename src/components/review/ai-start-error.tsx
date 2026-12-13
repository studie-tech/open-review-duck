"use client";

import Link from "next/link";
import { toast } from "sonner";
import { ShortcutHint } from "~/components/command-center";
import { isAiSetupError } from "~/lib/ai-availability";
import { reviewShortcuts } from "~/lib/review-shortcuts";

/** Displays a normalized error when an AI job cannot be started. */
export function showAiStartError(error: { message: string }) {
  if (!isAiSetupError(error.message)) {
    toast.error(error.message);
    return;
  }

  toast.error(error.message, {
    description: (
      <Link
        href="/settings/ai"
        className="text-lime hover:text-cloud mt-1 inline-flex items-center gap-2 font-medium underline underline-offset-4"
      >
        Set up provider
        <ShortcutHint shortcut={reviewShortcuts.aiSettings} />
      </Link>
    ),
    duration: 15_000,
  });
}
