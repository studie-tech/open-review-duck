// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FindingThresholdSetting } from "./finding-threshold";

const state = vi.hoisted(() => ({
  options: {} as {
    onMutate: (saved: { threshold: string }) => { previous?: string };
    onError: (
      error: Error,
      saved: undefined,
      context: { previous?: string },
    ) => void;
  },
  save: vi.fn(),
  setData: vi.fn(),
  threshold: undefined as "low" | "medium" | "high" | undefined,
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      finding: {
        threshold: { getData: () => state.threshold, setData: state.setData },
      },
    }),
    finding: {
      setThreshold: {
        useMutation: (options: typeof state.options) => {
          state.options = options;
          return { isPending: false, mutate: state.save };
        },
      },
      threshold: { useQuery: () => ({ data: state.threshold }) },
    },
  },
}));

afterEach(cleanup);

it("shows what a repository reports and changes it", async () => {
  state.threshold = "medium";
  render(<FindingThresholdSetting repositoryId="repository-1" />);
  const select = screen.getByRole("combobox", { name: "Findings to report" });
  expect(select).toHaveDisplayValue("Medium and above");
  await userEvent.selectOptions(select, "High and above");
  expect(state.save).toHaveBeenCalledWith({
    repositoryId: "repository-1",
    threshold: "high",
  });
});

it("cannot be changed before it is known", () => {
  state.threshold = undefined;
  render(<FindingThresholdSetting repositoryId="repository-1" />);
  expect(screen.getByRole("combobox")).toBeDisabled();
});

it("goes back to what is stored when saving fails", () => {
  state.threshold = "low";
  render(<FindingThresholdSetting repositoryId="repository-1" />);
  const context = state.options.onMutate({ threshold: "high" });
  expect(state.setData).toHaveBeenLastCalledWith(expect.anything(), "high");
  state.options.onError(new Error("offline"), undefined, context);
  expect(state.setData).toHaveBeenLastCalledWith(expect.anything(), "low");
});
