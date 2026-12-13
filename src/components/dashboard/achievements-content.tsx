"use client";

import { Award, Check, Clock3, Flame, Star } from "lucide-react";
import {
  achievementCardsGridClassName,
  achievementStatsGridClassName,
} from "~/components/dashboard/achievements-layout";
import { PageContainer } from "~/components/page-container";
import { hydratedQueryOptions } from "~/lib/hydration-clock";
import { api, type RouterOutputs } from "~/trpc/react";

type Gamification = RouterOutputs["review"]["gamification"];

/** Renders review achievements from automatically refreshed progress data. */
export function AchievementsContent({
  initialStats,
  fetchedAt,
}: {
  initialStats: Gamification;
  fetchedAt: number;
}) {
  const progress = api.review.gamification.useQuery(
    undefined,
    hydratedQueryOptions(initialStats, fetchedAt),
  );
  const stats = progress.data ?? initialStats;
  const achievements = [
    {
      title: "First principles",
      description: "Sign off on your first review unit",
      progress: Math.min(stats.totalSignOffs, 1),
      target: 1,
      icon: Check,
    },
    {
      title: "Dependency diver",
      description: "Sign off on 50 review units",
      progress: Math.min(stats.totalSignOffs, 50),
      target: 50,
      icon: Star,
    },
    {
      title: "Sustained attention",
      description: "Build a seven-day review streak",
      progress: Math.min(stats.longestStreak, 7),
      target: 7,
      icon: Flame,
    },
    {
      title: "Deep reviewer",
      description: "Spend two focused hours reviewing",
      progress: Math.min(Math.floor(stats.reviewSeconds / 60), 120),
      target: 120,
      unit: "min",
      icon: Clock3,
    },
  ] satisfies Array<{
    title: string;
    description: string;
    progress: number;
    target: number;
    unit?: string;
    icon: typeof Award;
  }>;
  const statCards = [
    {
      label: "Current streak",
      value: `${stats.currentStreak} ${stats.currentStreak === 1 ? "day" : "days"}`,
      icon: Flame,
    },
    { label: "Experience", value: `${stats.experiencePoints} XP`, icon: Award },
    {
      label: "Units understood",
      value: String(stats.totalSignOffs),
      icon: Check,
    },
  ];

  return (
    <PageContainer className="@container/achievements">
      <p className="text-lime text-xs font-semibold tracking-[.18em] uppercase">
        Progress
      </p>
      <h1 className="font-editorial mt-3 text-4xl font-medium tracking-[-.04em]">
        Build a review practice
      </h1>
      <p className="text-mist mt-2 text-sm">
        Rewards recognize careful attention—not speed, volume, or rubber
        stamping.
      </p>

      <section
        aria-label="Review statistics"
        className={achievementStatsGridClassName}
      >
        {statCards.map(({ label, value, icon: StatIcon }) => (
          <article
            key={label}
            className="bg-surface min-w-0 rounded-2xl border border-line p-3 shadow-[0_14px_40px_var(--app-shadow)] @min-[36rem]/achievements:p-5"
          >
            <StatIcon className="text-lime size-4" aria-hidden="true" />
            <p className="text-mist mt-3 text-[11px] leading-4 @min-[36rem]/achievements:mt-6 @min-[36rem]/achievements:text-xs">
              {label}
            </p>
            <p className="mt-1 text-lg font-semibold tabular-nums @min-[36rem]/achievements:mt-2 @min-[36rem]/achievements:text-2xl">
              {value}
            </p>
          </article>
        ))}
      </section>

      <section
        aria-label="Achievements"
        className={achievementCardsGridClassName}
      >
        {achievements.map(
          ({
            title,
            description,
            progress: value,
            target,
            unit,
            icon: Icon,
          }) => {
            const completed = value >= target;
            return (
              <article
                key={title}
                className="bg-surface/70 min-w-0 rounded-2xl border border-line p-4 @min-[36rem]/achievements:p-6"
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`grid size-10 shrink-0 place-items-center rounded-xl ${
                      completed
                        ? "bg-lime text-accent-foreground"
                        : "text-mist bg-surface-subtle"
                    }`}
                  >
                    <Icon className="size-4" aria-hidden="true" />
                  </span>
                  <span className="text-fog font-mono text-xs whitespace-nowrap">
                    {value}/{target}
                    {unit ? ` ${unit}` : ""}
                  </span>
                </div>
                <h2 className="mt-5 text-sm font-medium">{title}</h2>
                <p className="text-mist mt-2 text-xs">{description}</p>
                <div className="bg-surface-subtle mt-5 h-1.5 overflow-hidden rounded-full">
                  <div
                    role="progressbar"
                    aria-label={`${title} progress`}
                    aria-valuemin={0}
                    aria-valuemax={target}
                    aria-valuenow={value}
                    aria-valuetext={`${value} of ${target}${unit ? ` ${unit}` : ""}`}
                    className="bg-lime h-full rounded-full"
                    style={{
                      width: `${Math.min(100, (value / target) * 100)}%`,
                    }}
                  />
                </div>
              </article>
            );
          },
        )}
      </section>
    </PageContainer>
  );
}
