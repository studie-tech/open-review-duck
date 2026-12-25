// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { RepositoryLearnings } from "./repository-learnings";

const state = vi.hoisted(() => ({
  forget: vi.fn(),
  learnings: [] as unknown[],
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({ finding: { learnings: { invalidate: vi.fn() } } }),
    finding: {
      forget: {
        useMutation: () => ({ isPending: false, mutate: state.forget }),
      },
      learnings: { useQuery: () => ({ data: state.learnings }) },
    },
  },
}));

afterEach(cleanup);

it("says how a repository starts to learn", () => {
  state.learnings = [];
  render(<RepositoryLearnings repositoryId="repository-1" />);
  expect(screen.getByText(/Nothing yet/)).toBeVisible();
});

it("leads with the explanation and lets it be forgotten", async () => {
  state.learnings = [
    {
      id: "learning-1",
      createdAt: new Date("2026-09-01T10:00:00Z"),
      createdBy: "Olga",
      dismissal: "intended",
      note: "The proxy checks this.",
      path: "src/a.ts",
      title: "Missing check",
    },
  ];
  render(<RepositoryLearnings repositoryId="repository-1" />);
  expect(screen.getByText("The proxy checks this.")).toBeVisible();
  expect(screen.getByText("Missing check")).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Forget Missing check" }),
  );
  expect(state.forget).toHaveBeenCalledWith({ learningId: "learning-1" });
});
