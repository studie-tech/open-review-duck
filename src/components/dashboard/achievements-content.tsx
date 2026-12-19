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

const numberFormat = new Intl.NumberFormat("en-US");

type AchievementTrack = {
  key: string;
  icon: typeof Award;
  unit?: string;
  measure: (stats: Gamification) => number;
  tiers: Array<{ title: string; description: string; target: number }>;
};

/**
 * Each track climbs through tiers, so there is always a next goal: the card
 * shows the first tier not yet earned, or the last one once all are earned.
 */
const achievementTracks: AchievementTrack[] = [
  {
    key: "units",
    icon: Check,
    measure: (stats) => stats.totalSignOffs,
    tiers: [
      {
        title: "First principles",
        description: "Sign off your first review unit",
        target: 1,
      },
      {
        title: "Dependency diver",
        description: "Sign off 50 review units",
        target: 50,
      },
      {
        title: "Module mapper",
        description: "Sign off 500 review units",
        target: 500,
      },
      {
        title: "System cartographer",
        description: "Sign off 5,000 review units",
        target: 5_000,
      },
      {
        title: "Codebase historian",
        description: "Sign off 50,000 review units",
        target: 50_000,
      },
      {
        title: "Living archive",
        description: "Sign off 250,000 review units",
        target: 250_000,
      },
    ],
  },
  {
    key: "streak",
    icon: Flame,
    unit: "days",
    measure: (stats) => stats.longestStreak,
    tiers: [
      {
        title: "Warming up",
        description: "Review three days in a row",
        target: 3,
      },
      {
        title: "Sustained attention",
        description: "Build a seven-day review streak",
        target: 7,
      },
      {
        title: "Habit formed",
        description: "Build a 30-day review streak",
        target: 30,
      },
      {
        title: "Unbroken",
        description: "Build a 100-day review streak",
        target: 100,
      },
    ],
  },
  {
    key: "focus",
    icon: Clock3,
    unit: "h",
    measure: (stats) => Math.floor(stats.reviewSeconds / 3600),
    tiers: [
      {
        title: "Deep reviewer",
        description: "Spend two focused hours reviewing",
        target: 2,
      },
      {
        title: "Focused craft",
        description: "Spend ten focused hours reviewing",
        target: 10,
      },
      {
        title: "Marathon reader",
        description: "Spend 50 focused hours reviewing",
        target: 50,
      },
      {
        title: "Steward",
        description: "Spend 200 focused hours reviewing",
        target: 200,
      },
    ],
  },
  {
    key: "days",
    icon: Star,
    unit: "days",
    measure: (stats) => stats.reviewDays,
    tiers: [
      {
        title: "Showing up",
        description: "Review on ten different days",
        target: 10,
      },
      {
        title: "Regular",
        description: "Review on 30 different days",
        target: 30,
      },
      {
        title: "Practice",
        description: "Review on 100 different days",
        target: 100,
      },
      {
        title: "Year of review",
        description: "Review on 365 different days",
        target: 365,
      },
    ],
  },
];

/** Locates a track's current tier from the measured value. */
export function achievementProgress(track: AchievementTrack, value: number) {
  const earned = track.tiers.filter(({ target }) => value >= target).length;
  const complete = earned === track.tiers.length;
  const current = track.tiers[complete ? earned - 1 : earned];
  if (!current) throw new Error(`Achievement track ${track.key} has no tiers`);
  return {
    key: track.key,
    icon: track.icon,
    unit: track.unit,
    tiers: track.tiers,
    title: current.title,
    description: current.description,
    target: current.target,
    value,
    earned,
    complete,
  };
}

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
  const achievements = achievementTracks.map((track) =>
    achievementProgress(track, track.measure(stats)),
  );
  const statCards = [
    {
      label: "Current streak",
      value: `${numberFormat.format(stats.currentStreak)} ${stats.currentStreak === 1 ? "day" : "days"}`,
      detail: `Longest ${numberFormat.format(stats.longestStreak)} ${stats.longestStreak === 1 ? "day" : "days"}`,
      icon: Flame,
    },
    {
      label: "Experience",
      value: `${numberFormat.format(stats.experiencePoints)} XP`,
      detail: `${numberFormat.format(Math.floor(stats.reviewSeconds / 3600))} h focused review`,
      icon: Award,
    },
    {
      label: "Units understood",
      value: numberFormat.format(stats.totalSignOffs),
      detail: `Across ${numberFormat.format(stats.reviewDays)} review ${stats.reviewDays === 1 ? "day" : "days"}`,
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
        {statCards.map(({ label, value, detail, icon: StatIcon }) => (
          <article
            key={label}
            className="bg-surface min-w-0 rounded-2xl border border-line p-3 shadow-[0_14px_40px_var(--app-shadow)] @min-[36rem]/achievements:p-5"
          >
            <StatIcon className="text-lime size-4" aria-hidden="true" />
            <p className="text-mist mt-3 text-[11px] leading-4 @min-[36rem]/achievements:mt-6 @min-[36rem]/achievements:text-xs">
              {label}
            </p>
            <p className="mt-1 text-lg font-semibold break-words tabular-nums @min-[36rem]/achievements:mt-2 @min-[36rem]/achievements:text-2xl">
              {value}
            </p>
            <p className="text-fog mt-1 hidden truncate text-xs @min-[36rem]/achievements:block">
              {detail}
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
            key,
            title,
            description,
            value,
            target,
            unit,
            earned,
            tiers,
            complete,
            icon: Icon,
          }) => {
            const shown = Math.min(value, target);
            const progressText = `${numberFormat.format(shown)}/${numberFormat.format(target)}${unit ? ` ${unit}` : ""}`;
            return (
              <article
                key={key}
                className="bg-surface/70 flex min-w-0 flex-col rounded-2xl border border-line p-4 @min-[36rem]/achievements:p-6"
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`grid size-10 shrink-0 place-items-center rounded-xl ${
                      earned > 0
                        ? "bg-lime text-accent-foreground"
                        : "text-mist bg-surface-subtle"
                    }`}
                  >
                    <Icon className="size-4" aria-hidden="true" />
                  </span>
                  {/* May break after the slash in a narrow card. */}
                  <span className="text-fog min-w-0 text-right font-mono text-xs">
                    {numberFormat.format(shown)}/<wbr />
                    {numberFormat.format(target)}
                    {unit ? ` ${unit}` : ""}
                  </span>
                </div>
                <h2 className="mt-5 text-sm font-medium">{title}</h2>
                <p className="text-mist mt-2 text-xs">{description}</p>
                <div className="mt-auto pt-5">
                  <div className="bg-line h-1.5 overflow-hidden rounded-full">
                    <div
                      role="progressbar"
                      aria-label={`${title} progress`}
                      aria-valuemin={0}
                      aria-valuemax={target}
                      aria-valuenow={shown}
                      aria-valuetext={progressText}
                      className="bg-lime h-full rounded-full"
                      style={{
                        width: `${Math.min(100, (shown / target) * 100)}%`,
                      }}
                    />
                  </div>
                  <div className="mt-3 flex items-center justify-between gap-2">
                    <span className="text-fog text-[11px]">
                      {complete
                        ? "Every tier earned"
                        : `Tier ${earned + 1} of ${tiers.length}`}
                    </span>
                    <span
                      role="img"
                      className="flex gap-1"
                      aria-label={`${earned} of ${tiers.length} tiers earned`}
                    >
                      {tiers.map((tier, index) => (
                        <span
                          key={tier.title}
                          title={tier.title}
                          className={`size-1.5 rounded-full ${
                            index < earned ? "bg-lime" : "bg-line-strong"
                          }`}
                        />
                      ))}
                    </span>
                  </div>
                </div>
              </article>
            );
          },
        )}
      </section>
    </PageContainer>
  );
}
