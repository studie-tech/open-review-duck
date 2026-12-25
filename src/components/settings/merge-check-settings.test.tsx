// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MergeCheckSettings } from "./merge-check-settings";

const state = vi.hoisted(() => ({
  save: vi.fn(),
  settings: {
    severity: null,
    checks: false,
    signOffs: false,
    lastError: null,
  } as {
    severity: "critical" | "high" | null;
    checks: boolean;
    signOffs: boolean;
    lastError: string | null;
  },
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({}),
    mergeCheck: {
      save: { useMutation: () => ({ isPending: false, mutate: state.save }) },
      settings: { useQuery: () => ({ data: state.settings }) },
    },
  },
}));

beforeEach(() => {
  state.save.mockReset();
  state.settings = {
    severity: null,
    checks: false,
    signOffs: false,
    lastError: null,
  };
});
afterEach(cleanup);

/** Renders the settings of one repository. */
function renderSettings(reviewIntakeMode: "all" | "manual" = "manual") {
  render(
    <MergeCheckSettings
      repository={{ id: "repository-1", provider: "github", reviewIntakeMode }}
    />,
  );
}

it("changes one condition and keeps the other", async () => {
  state.settings = { ...state.settings, signOffs: true };
  renderSettings();
  await userEvent.selectOptions(
    screen.getByRole("combobox", { name: "No open AI finding" }),
    "Critical or high",
  );
  expect(state.save).toHaveBeenCalledWith({
    repositoryId: "repository-1",
    severity: "high",
    checks: false,
    signOffs: true,
  });
});

it("explains how to require it once it is on", () => {
  renderSettings();
  expect(screen.queryByText(/required status checks/)).toBeNull();
  cleanup();
  state.settings = { ...state.settings, severity: "critical" };
  renderSettings();
  expect(screen.getByText(/required status checks/)).toHaveTextContent(
    "Only pull requests prepared in ReviewDuck get the status",
  );
  cleanup();
  renderSettings("all");
  expect(screen.getByText(/required status checks/)).not.toHaveTextContent(
    "Only pull requests",
  );
});

it("shows why the provider does not take the status", () => {
  state.settings = {
    severity: "critical",
    checks: false,
    signOffs: false,
    lastError: "GitHub refused the status.",
  };
  renderSettings();
  expect(screen.getByRole("alert")).toHaveTextContent(
    "GitHub refused the status.",
  );
});
