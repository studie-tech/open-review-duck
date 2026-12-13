import { PageContainer } from "~/components/page-container";
import { Skeleton } from "~/components/ui/skeleton";

/**
 * Shows the pull request inbox placeholder while it loads.
 *
 * It keeps the inbox's own frame: the My work views beside the list where
 * the page is wide enough, above it otherwise, then the filter card and
 * grouped rows, so nothing moves sideways when the data arrives.
 */
export default function PullRequestsLoading() {
  return (
    <PageContainer>
      <div className="flex flex-col justify-between gap-6 sm:flex-row sm:items-end">
        <div className="w-full max-w-xl">
          <Skeleton className="h-3 w-28" />
          <Skeleton className="mt-4 h-9 w-80 max-w-full" />
        </div>
        <div className="flex shrink-0 gap-2">
          <Skeleton className="h-11 w-28" />
          <Skeleton className="h-11 w-40" />
        </div>
      </div>
      <section className="@container/inbox mt-8">
        <div className="grid items-start gap-4 @4xl/inbox:grid-cols-[15rem_minmax(0,1fr)]">
          <div className="bg-surface/55 grid grid-cols-[repeat(auto-fit,minmax(6.5rem,1fr))] gap-1 rounded-2xl border border-line p-1.5 @4xl/inbox:flex @4xl/inbox:flex-col @4xl/inbox:gap-2 @4xl/inbox:p-3">
            <Skeleton className="hidden h-2.5 w-16 @4xl/inbox:block" />
            {[0, 1, 2, 3, 4, 5].map((tile) => (
              <Skeleton
                key={tile}
                className="h-12 @4xl/inbox:h-8 @4xl/inbox:w-full"
              />
            ))}
          </div>
          <div className="min-w-0">
            <div className="mb-4 flex items-end justify-between gap-3">
              <Skeleton className="h-5 w-40" />
              <Skeleton className="h-3 w-24" />
            </div>
            <div className="bg-surface/55 mb-3 space-y-2 rounded-2xl border border-line p-3">
              <Skeleton className="h-9 w-full max-w-sm" />
              <div className="flex flex-wrap gap-2">
                <Skeleton className="h-9 min-w-40 flex-[3]" />
                <Skeleton className="h-9 w-28" />
                <Skeleton className="h-9 min-w-32 flex-1" />
                <Skeleton className="h-9 min-w-32 flex-1" />
              </div>
            </div>
            <div className="overflow-hidden rounded-2xl border border-line">
              <Skeleton className="h-11 rounded-none" />
              {[0, 1, 2, 3].map((row) => (
                <div
                  key={row}
                  className="flex gap-3 border-t border-line p-4 @xl/inbox:p-5"
                >
                  <Skeleton className="size-9 shrink-0 rounded-xl" />
                  <div className="min-w-0 flex-1 space-y-2">
                    <Skeleton className="h-3 w-40 max-w-full" />
                    <Skeleton className="h-4 w-72 max-w-full" />
                    <Skeleton className="h-3 w-56 max-w-full" />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>
    </PageContainer>
  );
}
