// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AchievementsContent } from "./achievements-content";

vi.mock("~/trpc/react", () => ({
  api: {
    review: {
      gamification: { useQuery: () => ({ data: undefined }) },
    },
  },
}));

afterEach(cleanup);

const stats = {
  currentStreak: 0,
  longestStreak: 39,
  experiencePoints: 894_440,
  totalSignOffs: 76_434,
  reviewSeconds: 30 * 3600 + 59,
  reviewDays: 97,
};

describe("AchievementsContent", () => {
  it("formats large totals for reading", () => {
    render(<AchievementsContent initialStats={stats} fetchedAt={0} />);
    const statistics = screen.getByRole("region", {
      name: "Review statistics",
    });
    expect(within(statistics).getByText("894,440 XP")).toBeTruthy();
    expect(within(statistics).getByText("76,434")).toBeTruthy();
    expect(within(statistics).getByText("Longest 39 days")).toBeTruthy();
  });

  it("shows the next tier of each track instead of a finished goal", () => {
    render(<AchievementsContent initialStats={stats} fetchedAt={0} />);
    expect(screen.getByText("Living archive")).toBeTruthy();
    expect(screen.getByText("76,434/250,000")).toBeTruthy();
    expect(screen.getByText("Unbroken")).toBeTruthy();
    expect(screen.getByText("Marathon reader")).toBeTruthy();
    expect(screen.getByText("30/50 h")).toBeTruthy();
    expect(screen.getByText("Practice")).toBeTruthy();
    expect(screen.getByText("97/100 days")).toBeTruthy();
    expect(screen.getByLabelText("5 of 6 tiers earned")).toBeTruthy();
  });

  it("marks a track whose every tier is earned", () => {
    render(
      <AchievementsContent
        initialStats={{ ...stats, totalSignOffs: 300_000 }}
        fetchedAt={0}
      />,
    );
    expect(screen.getByText("Every tier earned")).toBeTruthy();
    expect(screen.getByText("250,000/250,000")).toBeTruthy();
  });
});
