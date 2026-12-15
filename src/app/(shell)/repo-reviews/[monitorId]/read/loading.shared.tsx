import { RepositoryReaderSkeleton } from "~/components/repo-reviews/repository-reader-skeleton";

/** Shows the repository reader's frame while the page resolves its branch. */
export default function RepositoryReaderLoading() {
  return <RepositoryReaderSkeleton />;
}
