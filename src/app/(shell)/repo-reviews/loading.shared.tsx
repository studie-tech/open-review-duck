import { PageContainer } from "~/components/page-container";
import { PageHeaderSkeleton } from "~/components/page-header";
import { Skeleton } from "~/components/ui/skeleton";

/** Shows the repository cockpit's loading shell. */
export default function RepoReviewsLoading() {
  return (
    <PageContainer>
      <PageHeaderSkeleton>
        <Skeleton className="h-11 w-full sm:w-44" />
      </PageHeaderSkeleton>
      <Skeleton className="h-[680px] rounded-3xl" />
    </PageContainer>
  );
}
