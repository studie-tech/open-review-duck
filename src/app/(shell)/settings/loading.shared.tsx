import { PageContainer } from "~/components/page-container";
import { PageHeaderSkeleton } from "~/components/page-header";
import { Skeleton } from "~/components/ui/skeleton";

/** Shows the settings placeholder while a settings page loads. */
export default function SettingsLoading() {
  return (
    <PageContainer>
      <PageHeaderSkeleton />
      <div className="grid gap-4 sm:grid-cols-2">
        <Skeleton className="h-24 rounded-2xl" />
        <Skeleton className="h-24 rounded-2xl" />
      </div>
      <div className="mt-4 space-y-3">
        <Skeleton className="h-28 rounded-2xl" />
        <Skeleton className="h-28 rounded-2xl" />
      </div>
    </PageContainer>
  );
}
