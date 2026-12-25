import { ClerkLoaded, ClerkLoading } from "@clerk/nextjs";
import { Check } from "lucide-react";
import Link from "next/link";

import { BrandMark } from "~/components/brand-mark";
import { ThemeToggle } from "~/components/theme-toggle";
import { Skeleton } from "~/components/ui/skeleton";

const highlights = [
  [
    "Review in dependency order",
    "Start with the code other changes rely on and work up to the complete feature.",
  ],
  [
    "Keep every sign-off",
    "Reviewed units stay approved across new commits until their logic changes.",
  ],
  [
    "Stay in sync with your provider",
    "Comments, approvals, and merges reach GitHub, GitLab, Azure DevOps, or Bitbucket.",
  ],
] as const;

/**
 * Holds the place of Clerk's account card while its browser client loads, at
 * the card's size, so the page neither looks empty nor jumps when it appears.
 */
function AccountCardSkeleton({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-label={label}
      className="bg-surface w-[25rem] max-w-full rounded-2xl border border-line px-10 pt-9 pb-8 shadow-[0_24px_70px_var(--app-shadow)]"
    >
      <Skeleton className="mx-auto h-5 w-44 rounded-md" />
      <Skeleton className="mx-auto mt-3 h-3.5 w-56 rounded-md" />
      <Skeleton className="mt-8 h-10 rounded-lg" />
      <div className="mt-6 flex items-center gap-4">
        <span className="h-px flex-1 bg-line" />
        <Skeleton className="h-3 w-5 rounded" />
        <span className="h-px flex-1 bg-line" />
      </div>
      <Skeleton className="mt-6 h-3.5 w-28 rounded-md" />
      <Skeleton className="mt-2.5 h-10 rounded-lg" />
      <Skeleton className="mt-6 h-10 rounded-lg" />
      <Skeleton className="mx-auto mt-9 h-3.5 w-52 rounded-md" />
    </div>
  );
}

/**
 * Lays out a hosted sign-in or sign-up page: the brand header, the Clerk card,
 * and a short reminder of what the account opens.
 */
export function HostedAccountPage({
  title,
  loadingLabel,
  children,
}: {
  title: string;
  loadingLabel: string;
  children: React.ReactNode;
}) {
  return (
    <main className="bg-ink relative flex min-h-screen flex-col overflow-hidden">
      <div className="studio-glow pointer-events-none absolute inset-0" />
      <header className="relative z-10 mx-auto flex w-full max-w-[1380px] items-center justify-between gap-3 px-5 py-5 sm:px-8">
        <Link
          href="/"
          className="flex items-center gap-3 font-semibold tracking-tight"
        >
          <BrandMark decorative className="size-10" />
          ReviewDuck.ai
        </Link>
        <ThemeToggle />
      </header>
      <div className="relative z-[1] mx-auto grid w-full max-w-[1380px] flex-1 grid-cols-[minmax(0,1fr)] content-center items-center justify-items-center gap-12 px-5 pt-4 pb-16 sm:px-8 lg:grid-cols-[minmax(0,1fr)_auto] lg:justify-items-stretch lg:gap-20 lg:pb-24">
        <div className="w-full max-w-[25rem] lg:order-last">
          <ClerkLoading>
            <AccountCardSkeleton label={loadingLabel} />
          </ClerkLoading>
          <ClerkLoaded>{children}</ClerkLoaded>
        </div>
        <section className="w-full max-w-[25rem] sm:max-w-2xl lg:max-w-xl">
          <p className="text-fog text-[10px] font-bold tracking-[.18em] uppercase">
            Human-centric pull request review
          </p>
          <h2 className="font-editorial mt-4 text-4xl leading-[1.02] font-medium tracking-[-.045em] text-balance lg:text-6xl">
            {title}
          </h2>
          <ul className="mt-8 grid gap-5 sm:grid-cols-3 sm:gap-6 lg:mt-10 lg:grid-cols-1">
            {highlights.map(([heading, body]) => (
              <li key={heading} className="flex gap-3">
                <span className="bg-lime text-accent-foreground mt-0.5 grid size-5 shrink-0 place-items-center rounded-full">
                  <Check className="size-3" strokeWidth={3} />
                </span>
                <span>
                  <span className="block text-sm font-semibold tracking-tight">
                    {heading}
                  </span>
                  <span className="text-mist mt-1 block text-sm leading-6">
                    {body}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </main>
  );
}
