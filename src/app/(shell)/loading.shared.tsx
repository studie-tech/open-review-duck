import { PageContainer } from "~/components/page-container";
import { PageHeaderSkeleton } from "~/components/page-header";
import { Skeleton } from "~/components/ui/skeleton";

/** Shows an immediate content placeholder while a shell section loads. */
export default function ShellSectionLoading() {
  return (
    <PageContainer>
      <PageHeaderSkeleton />
      <div className="space-y-3">
        <Skeleton className="h-24 rounded-2xl" />
        <Skeleton className="h-24 rounded-2xl" />
        <Skeleton className="h-24 rounded-2xl" />
      </div>
    </PageContainer>
  );
}
