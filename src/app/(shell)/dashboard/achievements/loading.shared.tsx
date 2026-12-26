import {
  achievementCardsGridClassName,
  achievementStatsGridClassName,
} from "~/components/dashboard/achievements-layout";
import { PageContainer } from "~/components/page-container";
import { PageHeaderSkeleton } from "~/components/page-header";
import { Skeleton } from "~/components/ui/skeleton";

/** Shows the achievements placeholder while gamification data loads. */
export default function AchievementsLoading() {
  return (
    <PageContainer className="@container/achievements">
      <PageHeaderSkeleton />
      <div className={achievementStatsGridClassName}>
        {["streak", "experience", "units"].map((stat) => (
          <Skeleton
            key={stat}
            className="h-24 rounded-2xl @min-[36rem]/achievements:h-36"
          />
        ))}
      </div>
      <div className={achievementCardsGridClassName}>
        {["first", "diver", "streak", "deep"].map((achievement) => (
          <Skeleton key={achievement} className="h-48 rounded-2xl" />
        ))}
      </div>
    </PageContainer>
  );
}
