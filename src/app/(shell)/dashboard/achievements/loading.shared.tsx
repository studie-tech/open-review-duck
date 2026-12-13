import {
  achievementCardsGridClassName,
  achievementStatsGridClassName,
} from "~/components/dashboard/achievements-layout";
import { PageContainer } from "~/components/page-container";
import { Skeleton } from "~/components/ui/skeleton";

/** Shows the achievements placeholder while gamification data loads. */
export default function AchievementsLoading() {
  return (
    <PageContainer className="@container/achievements">
      <Skeleton className="h-3 w-28" />
      <Skeleton className="mt-4 h-9 w-72 max-w-full" />
      <Skeleton className="mt-3 h-4 w-96 max-w-full" />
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
