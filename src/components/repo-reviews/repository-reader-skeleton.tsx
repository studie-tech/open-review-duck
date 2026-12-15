import { ArrowLeft, GitBranch, RotateCcw, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";

/**
 * The repository reader's frame while its file index loads.
 *
 * It takes over the viewport exactly as the reader does, with the same
 * header, review path column, code pane and footer, so the shell never shows
 * through and nothing shifts when the reader arrives. Once the branch is
 * known its name replaces the header placeholder, and a failed load says so
 * in the code pane with a way to try again.
 */
export function RepositoryReaderSkeleton({
  repository,
  error,
  onRetry,
}: {
  repository?: { owner: string; name: string; branch: string };
  error?: string;
  onRetry?: () => void;
}) {
  return (
    <div
      aria-busy={error ? undefined : "true"}
      aria-label={
        error ? "Repository reader failed to load" : "Loading repository reader"
      }
      className="bg-ink fixed inset-0 z-40 flex flex-col overflow-clip"
      role="status"
    >
      <div className="bg-panel flex h-16 shrink-0 items-center gap-3 border-b border-line px-3 sm:px-5">
        {repository ? (
          <Button size="icon" variant="ghost" asChild>
            <Link href="/repo-reviews" aria-label="Back to repo reviews">
              <ArrowLeft className="size-4" />
            </Link>
          </Button>
        ) : (
          <Skeleton className="size-9 rounded-xl" />
        )}
        <Skeleton className="h-9 w-16 rounded-xl" />
        <div className="min-w-0 flex-1 space-y-1.5">
          {repository ? (
            <>
              <div className="text-cloud truncate text-sm font-semibold">
                {repository.owner}/{repository.name}
              </div>
              <div className="text-mist flex min-w-0 items-center gap-2 text-[11px]">
                <GitBranch className="size-3 shrink-0" />
                <span className="truncate">{repository.branch}</span>
              </div>
            </>
          ) : (
            <>
              <Skeleton className="h-3.5 w-48 max-w-full" />
              <Skeleton className="h-2.5 w-32 max-w-full" />
            </>
          )}
        </div>
        <Skeleton className="hidden h-9 w-32 rounded-xl sm:block" />
        <Skeleton className="hidden h-6 w-44 sm:block" />
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="bg-panel border-line hidden w-[320px] shrink-0 flex-col gap-3 border-r p-3 md:flex">
          <Skeleton className="h-10 w-full" />
          {["w-40", "w-56", "w-48", "w-36", "w-52", "w-44"].map((width) => (
            <Skeleton key={width} className={`h-4 ${width}`} />
          ))}
        </div>
        <div className="bg-code flex min-w-0 flex-1 flex-col">
          <div className="bg-panel border-line flex min-h-14 shrink-0 items-center gap-3 border-b px-4">
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-3 w-64 max-w-full" />
              <Skeleton className="h-2.5 w-44 max-w-full" />
            </div>
          </div>
          {error ? (
            <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center">
              <div className="max-w-sm">
                <TriangleAlert className="text-coral mx-auto size-8" />
                <h2 className="text-cloud mt-4 font-semibold">
                  The repository could not be opened
                </h2>
                <p className="text-mist mt-2 text-sm">{error}</p>
                {onRetry && (
                  <Button className="mt-5" size="sm" onClick={onRetry}>
                    <RotateCcw className="size-4" /> Try again
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div className="min-h-0 flex-1 space-y-2.5 p-5">
              {["w-3/4", "w-1/2", "w-2/3", "w-5/6", "w-1/3", "w-3/5"].map(
                (width) => (
                  <Skeleton key={width} className={`h-3 ${width}`} />
                ),
              )}
            </div>
          )}
          <div className="bg-panel border-line flex h-16 shrink-0 items-center justify-between gap-3 border-t px-3 sm:px-4">
            <Skeleton className="h-9 w-10 sm:w-28" />
            <div className="flex flex-1 justify-end gap-2 sm:flex-none">
              <Skeleton className="h-9 w-10 sm:w-24" />
              <Skeleton className="h-9 flex-1 sm:w-40 sm:flex-none" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
