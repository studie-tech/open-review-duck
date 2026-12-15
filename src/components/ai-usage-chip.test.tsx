// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "~/trpc/react";
import { AiUsageChip } from "./ai-usage-chip";

const queryState = vi.hoisted(() => ({
  configuration: null as null | {
    mode: "off" | "on_demand" | "automatic";
    configuration: {
      provider: string;
      useManagedModels: boolean;
    } | null;
  },
  planUsage: null as null | {
    usedTokens: number;
    runningTokens?: number;
    limitTokens: number;
    remainingTokens: number;
    resetsAt: Date;
  },
}));

vi.mock("~/trpc/react", () => ({
  api: {
    ai: {
      configuration: {
        useQuery: vi.fn(() => ({ data: queryState.configuration })),
      },
      planUsage: {
        useQuery: vi.fn(() => ({ data: queryState.planUsage })),
      },
    },
  },
}));

afterEach(() => {
  cleanup();
  queryState.configuration = null;
  queryState.planUsage = null;
});

describe("AiUsageChip", () => {
  it("shows compact SaaS token usage in the header control", () => {
    queryState.planUsage = {
      usedTokens: 25_000,
      limitTokens: 100_000,
      remainingTokens: 75_000,
      resetsAt: new Date("2026-09-01T00:00:00Z"),
    };

    render(<AiUsageChip deploymentMode="saas" />);

    expect(
      screen.getByRole("link", {
        name: "AI usage, 25k of 100k tokens used, 75k left · resets Sep 1",
      }),
    ).toHaveAttribute("href", "/settings/ai");
    expect(screen.getByText("25k/100k")).toBeInTheDocument();
    expect(
      screen.getByRole("progressbar", { name: "Monthly AI token usage" }),
    ).toHaveAttribute("aria-valuenow", "25000");
  });

  it("counts running work and labels it as provisional", () => {
    queryState.planUsage = {
      usedTokens: 7_337_000,
      runningTokens: 7_300_000,
      limitTokens: 20_000_000,
      remainingTokens: 12_663_000,
      resetsAt: new Date("2027-01-01T00:00:00Z"),
    };

    const { container } = render(<AiUsageChip deploymentMode="saas" />);

    expect(screen.getByText("7.3m/20m")).toBeInTheDocument();
    expect(
      screen.getByRole("link", {
        name: "AI usage, 7.3m of 20m tokens used, Includes 7.3m from work still running, provisional until it finishes · 12.7m left · resets Jan 1",
      }),
    ).toBeInTheDocument();
    expect(container.querySelector("[data-ai-running]")).not.toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(
      "AI usage includes about 7.3m tokens from work still running.",
    );
  });

  it("polls while a run is live, even before it has spent anything", () => {
    queryState.planUsage = {
      usedTokens: 0,
      limitTokens: 100_000,
      remainingTokens: 100_000,
      resetsAt: new Date("2027-01-01T00:00:00Z"),
    };
    render(<AiUsageChip deploymentMode="saas" />);

    const options = vi
      .mocked(api.ai.planUsage.useQuery)
      .mock.calls.at(-1)?.[1] as unknown as {
      refetchInterval: (query: {
        state: { data?: { activeJobs: number } };
      }) => number | false;
    };
    expect(
      options.refetchInterval({ state: { data: { activeJobs: 1 } } }),
    ).toBe(15_000);
    expect(
      options.refetchInterval({ state: { data: { activeJobs: 0 } } }),
    ).toBe(false);
  });

  const statusCases = [
    {
      name: "disabled configuration",
      status: "Off",
      dot: "bg-fog",
      configuration: { mode: "off" as const, configuration: null },
    },
    {
      name: "unconfigured local provider",
      status: "Setup",
      dot: "bg-lime",
      configuration: { mode: "on_demand" as const, configuration: null },
    },
    {
      name: "configured local provider",
      status: "Connected",
      dot: "bg-addition",
      configuration: {
        mode: "on_demand" as const,
        configuration: { provider: "ollama", useManagedModels: false },
      },
    },
  ];

  it.each(statusCases)("shows $status for $name", (testCase) => {
    queryState.configuration = testCase.configuration;
    const { container } = render(<AiUsageChip deploymentMode="local" />);

    expect(screen.getByText(testCase.status)).toBeVisible();
    // Phones hide the label, so the dot must carry the same state.
    expect(container.querySelector("[data-ai-state-dot]")).toHaveClass(
      testCase.dot,
    );
    expect(
      screen.getByRole("link", {
        name: new RegExp(`AI assistant, ${testCase.status}`),
      }),
    ).toHaveAttribute("href", "/settings/ai");
  });
});
