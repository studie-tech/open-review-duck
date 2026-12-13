import type { LucideIcon } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { BrandMark } from "~/components/brand-mark";
import { Button } from "~/components/ui/button";
import {
  LinkNavigationStatus,
  LinkPendingSpinner,
} from "~/components/ui/link-status";
import { cn } from "~/lib/utils";

interface RecoveryPanelProps {
  /** The ways forward, such as a retry button and recovery links. */
  actions: ReactNode;
  description: ReactNode;
  eyebrow: string;
  /**
   * `screen` fills the viewport and carries the brand, for pages rendered
   * without the app shell; `section` fills the shell's content area.
   */
  layout: "screen" | "section";
  title: string;
  tone?: "error" | "neutral";
}

/** Frames an error or missing-page message with its recovery actions. */
export function RecoveryPanel({
  actions,
  description,
  eyebrow,
  layout,
  title,
  tone = "error",
}: RecoveryPanelProps) {
  return (
    <main
      className={cn(
        "text-cloud grid place-items-center px-5",
        layout === "screen"
          ? "bg-ink min-h-dvh py-10"
          : "min-h-[calc(100dvh-16rem)] py-10 sm:px-8 sm:py-14",
      )}
    >
      <section className="@container w-full max-w-xl rounded-2xl border border-line bg-panel/75 p-6 shadow-2xl shadow-black/10 sm:p-8">
        {layout === "screen" && (
          <Link
            href="/"
            className="text-cloud mb-6 inline-flex items-center gap-2.5 text-sm font-semibold tracking-tight"
          >
            <BrandMark className="size-8" />
            ReviewDuck
          </Link>
        )}
        <p
          className={cn(
            "text-[10px] font-semibold tracking-[.16em] uppercase",
            tone === "error" ? "text-coral" : "text-fog",
          )}
        >
          {eyebrow}
        </p>
        <h1 className="mt-3 font-serif text-3xl tracking-tight text-balance">
          {title}
        </h1>
        <div className="text-mist mt-3 text-sm leading-6 text-pretty">
          {description}
        </div>
        <div className="mt-6 flex flex-col gap-3 *:w-full @md:flex-row @md:flex-wrap @md:items-center @md:*:w-auto">
          {actions}
        </div>
      </section>
    </main>
  );
}

/** Links to a recovery destination, showing progress while it navigates. */
export function RecoveryLink({
  href,
  icon: Icon,
  label,
  variant = "secondary",
}: {
  href: string;
  icon: LucideIcon;
  label: string;
  variant?: "primary" | "secondary";
}) {
  return (
    <Button variant={variant} asChild>
      <Link href={href}>
        <LinkNavigationStatus
          idle={<Icon className="size-4" />}
          pending={<LinkPendingSpinner />}
        />
        {label}
      </Link>
    </Button>
  );
}
