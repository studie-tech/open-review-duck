// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutomaticReviews } from "./automatic-reviews";

const state = vi.hoisted(() => ({
  configuration: {} as Record<string, unknown> | undefined,
  mutate: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("~/trpc/react", () => ({
  api: {
    ai: {
      configuration: { useQuery: () => ({ data: state.configuration }) },
    },
    provider: {
      updateRepositoryAutomaticReviews: {
        useMutation: (options: {
          onSuccess: (result: { automaticReviews: boolean }) => void;
        }) => ({
          isPending: false,
          mutate: (input: { repositoryId: string; enabled: boolean }) => {
            state.mutate(input);
            options.onSuccess({ automaticReviews: input.enabled });
          },
        }),
      },
    },
  },
}));

const available = {
  mode: "on_demand",
  ready: true,
  deepReviewAvailable: true,
};

/** Renders the setting for a repository in the given state. */
function renderSetting(
  repository: { on?: boolean; error?: string | null } = {},
) {
  const onChanged = vi.fn();
  render(
    <AutomaticReviews
      onChanged={onChanged}
      repository={{
        id: "repository",
        automaticReviews: repository.on ?? false,
        automaticReviewLastError: repository.error ?? null,
      }}
    />,
  );
  return {
    onChanged,
    toggle: screen.getByRole("checkbox", { name: "Automatic AI reviews" }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.configuration = available;
});
afterEach(cleanup);

describe("AutomaticReviews", () => {
  it("turns automatic reviews on for the repository", async () => {
    const { onChanged, toggle } = renderSetting();
    await userEvent.click(toggle);
    expect(state.mutate).toHaveBeenCalledWith({
      repositoryId: "repository",
      enabled: true,
    });
    expect(onChanged).toHaveBeenCalledWith(true);
  });

  it.each([
    [{ mode: "off" }, "AI assistance is turned off."],
    [{ ready: false }, "No AI provider is set up."],
    [{ deepReviewAvailable: false }, "Automatic reviews need a paid plan."],
  ])("explains why they cannot be turned on with %o", (override, reason) => {
    state.configuration = { ...available, ...override };
    const { toggle } = renderSetting();
    expect(toggle).toBeDisabled();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Open AI settings" }),
    ).toHaveAttribute("href", "/settings/ai");
  });

  it("can be turned off even when they can no longer run", async () => {
    state.configuration = { ...available, deepReviewAvailable: false };
    const { toggle } = renderSetting({ on: true });
    await userEvent.click(toggle);
    expect(state.mutate).toHaveBeenCalledWith({
      repositoryId: "repository",
      enabled: false,
    });
  });

  it("shows why the last revision was not reviewed", () => {
    renderSetting({ on: true, error: "Monthly AI token limit reached" });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Monthly AI token limit reached",
    );
  });
});
