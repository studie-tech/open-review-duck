import { Skeleton } from "~/components/ui/skeleton";

/**
 * Shows the repository reader's frame while it loads.
 *
 * It takes over the viewport exactly as the reader does, with the same
 * header, review path column, code pane and footer, so the shell never shows
 * through and nothing shifts when the reader arrives.
 */
export default function RepositoryReaderLoading() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading repository reader"
      className="bg-ink fixed inset-0 z-40 flex flex-col overflow-clip"
      role="status"
    >
      <div className="bg-panel flex h-16 shrink-0 items-center gap-3 border-b border-line px-3 sm:px-5">
        <Skeleton className="size-9 rounded-xl" />
        <Skeleton className="h-9 w-16 rounded-xl" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <Skeleton className="h-3.5 w-48 max-w-full" />
          <Skeleton className="h-2.5 w-32 max-w-full" />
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
          <div className="min-h-0 flex-1 space-y-2.5 p-5">
            {["w-3/4", "w-1/2", "w-2/3", "w-5/6", "w-1/3", "w-3/5"].map(
              (width) => (
                <Skeleton key={width} className={`h-3 ${width}`} />
              ),
            )}
          </div>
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
