import { PageContainer } from "~/components/page-container";
import { PageHeaderSkeleton } from "~/components/page-header";
import { Skeleton } from "~/components/ui/skeleton";

/** Shows the workspace overview placeholder while the dashboard loads. */
export default function DashboardLoading() {
  return (
    <PageContainer>
      <PageHeaderSkeleton>
        <Skeleton className="h-16 w-full rounded-2xl sm:w-96" />
      </PageHeaderSkeleton>
      <div className="grid gap-5 lg:grid-cols-2">
        <Skeleton className="h-[29rem] rounded-3xl" />
        <Skeleton className="h-[29rem] rounded-3xl" />
      </div>
      <div className="mt-10 grid gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <Skeleton className="h-96 rounded-3xl" />
        <Skeleton className="h-80 rounded-3xl" />
      </div>
    </PageContainer>
  );
}
