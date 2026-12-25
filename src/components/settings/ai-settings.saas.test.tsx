// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SaasAiSettings } from "./ai-settings.saas";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  configurationInvalidate: vi.fn(),
  guidanceInvalidate: vi.fn(),
  refresh: vi.fn(),
  toastSuccess: vi.fn(),
  savePending: false,
}));

type SaasSettingsProps = ComponentProps<typeof SaasAiSettings>;
type SaasConfiguration = SaasSettingsProps["initialConfiguration"];
type PlanUsage = SaasSettingsProps["initialPlanUsage"];

const freeConfiguration: SaasConfiguration = {
  canEditPrompts: false,
  mode: "on_demand",
  managedModel: "provider/model",
  managedModels: ["provider/model"],
  reviewPullRequests: false,
  autoPublishFindings: false,
  publishReviewSummary: false,
  maxReviewTokens: null,
  deepReviewAvailable: false,
  ready: true,
  configuration: {
    provider: "openrouter",
    model: "provider/model",
    baseUrl: null,
    useManagedModels: true,
    hasApiKey: false,
    hasHeaders: false,
  },
};

const freeUsage: PlanUsage = {
  tier: "free",
  subscribed: false,
  usedTokens: 12_500,
  settledTokens: 12_500,
  runningTokens: 0,
  activeJobs: 0,
  limitTokens: 100_000,
  remainingTokens: 87_500,
  resetsAt: new Date("2026-09-01T00:00:00Z"),
  planLimits: {
    free: 100_000,
    pro: 20_000_000,
    growth: 60_000_000,
    scale: 200_000_000,
    ultra: 1_000_000_000,
  },
};

/** Renders SaaS settings with concise configuration and usage variations. */
function renderSaasSettings({
  configuration = {},
  usage = {},
}: {
  configuration?: Partial<SaasConfiguration>;
  usage?: Partial<PlanUsage>;
} = {}) {
  return render(
    <SaasAiSettings
      initialConfiguration={{ ...freeConfiguration, ...configuration }}
      initialPlanUsage={{ ...freeUsage, ...usage }}
      fetchedAt={Date.now()}
    />,
  );
}

vi.mock("@clerk/nextjs", () => ({
  PricingTable: () => <div data-testid="clerk-pricing-table" />,
  Show: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@clerk/nextjs/experimental", () => ({
  SubscriptionDetailsButton: ({ children }: { children: ReactNode }) =>
    children,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: mocks.toastSuccess },
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      ai: { configuration: { invalidate: mocks.configurationInvalidate } },
      workspace: { guidance: { invalidate: mocks.guidanceInvalidate } },
    }),
    ai: {
      planUsage: {
        useQuery: (_input: unknown, options: { initialData: unknown }) => ({
          data: options.initialData,
        }),
      },
      saveConfiguration: {
        useMutation: (options: { onSuccess: () => void }) => ({
          mutate: (input: unknown) => {
            mocks.save(input);
            options.onSuccess();
          },
          isPending: mocks.savePending,
        }),
      },
    },
  },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.savePending = false;
});

describe("SaasAiSettings", () => {
  it("shows usage and Clerk billing without a model picker", async () => {
    const user = userEvent.setup();
    renderSaasSettings();

    expect(
      screen.getByRole("heading", {
        name: "Usage, preferences, and billing",
      }),
    ).toBeVisible();
    expect(screen.getByText("12,500")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Plans" })).toBeVisible();
    // Clerk billing loads after first paint, so it arrives asynchronously.
    expect(await screen.findByTestId("clerk-pricing-table")).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Monthly token usage" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Assistant preferences" }),
    ).toBeVisible();
    expect(
      screen.getByText(/spend tokens.*fixed by the SaaS deployment/i),
    ).toBeVisible();
    expect(
      screen
        .getByRole("heading", { name: "Monthly token usage" })
        .closest("section"),
    ).toHaveClass("h-full");
    expect(
      screen
        .getByRole("heading", { name: "Assistant preferences" })
        .closest("section"),
    ).toHaveClass("h-full");
    expect(screen.queryByText("Managed model")).not.toBeInTheDocument();
    expect(screen.queryByText("Model prompts")).not.toBeInTheDocument();
    expect(screen.getByText("Tokens per review")).toBeVisible();
    expect(
      screen.getByRole("checkbox", { name: "Review the full pull request" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("checkbox", {
        name: "Publish findings automatically",
      }),
    ).toBeDisabled();
    expect(
      screen.getByText(/Pull-request review needs a paid plan/),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Save preferences" }),
    ).toBeDisabled();

    await user.selectOptions(
      screen.getByRole("combobox", { name: /Assistance timing/ }),
      "automatic",
    );
    await user.click(screen.getByRole("button", { name: "Save preferences" }));
    expect(mocks.save).toHaveBeenCalledWith({
      provider: "openrouter",
      model: "provider/model",
      clearApiKey: false,
      clearHeaders: false,
      headers: {},
      useManagedModels: true,
      mode: "automatic",
      reviewPullRequests: false,
      autoPublishFindings: false,
      publishReviewSummary: false,
      maxReviewTokens: null,
    });
    expect(mocks.configurationInvalidate).toHaveBeenCalledOnce();
    expect(mocks.guidanceInvalidate).toHaveBeenCalledOnce();
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(mocks.toastSuccess).toHaveBeenCalledWith("AI preferences saved");
  });

  it("labels the part of the usage that running work has spent", () => {
    renderSaasSettings({
      usage: {
        usedTokens: 60_000,
        settledTokens: 12_500,
        runningTokens: 47_500,
        remainingTokens: 40_000,
      },
    });

    expect(screen.getByText("60,000")).toBeVisible();
    expect(screen.getByText("47,500")).toBeVisible();
    expect(
      screen.getByText(/tokens from work still running\. That part/),
    ).toHaveTextContent(
      "Includes 47,500 tokens from work still running. That part is provisional until the work finishes or is stopped.",
    );
    // Polling refreshes the figure, so a rounded copy is announced politely.
    expect(
      screen.getByText("Includes about 48k tokens from work still running."),
    ).toHaveAttribute("role", "status");
  });

  it("does not mention running work when there is none", () => {
    renderSaasSettings();
    expect(
      screen.queryByText(/tokens from work still running/),
    ).not.toBeInTheDocument();
  });

  it("names repository audits as the largest use of tokens", () => {
    renderSaasSettings();
    expect(
      screen.getByText("Repository audits and compliance checks"),
    ).toBeVisible();
    expect(
      screen.getByText(/One agent per file across a whole branch/),
    ).toHaveTextContent("so these are by far the largest use");
  });

  it("saves the review summary preference", async () => {
    const user = userEvent.setup();
    renderSaasSettings({ configuration: { deepReviewAvailable: true } });
    await user.click(
      screen.getByRole("checkbox", { name: "Post a review summary" }),
    );
    await user.click(screen.getByRole("button", { name: "Save preferences" }));
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({
        autoPublishFindings: false,
        publishReviewSummary: true,
      }),
    );
  });

  it("saves the automatic publish preference", async () => {
    const user = userEvent.setup();
    renderSaasSettings({
      configuration: {
        reviewPullRequests: true,
        deepReviewAvailable: true,
      },
    });

    await user.click(
      screen.getByRole("checkbox", {
        name: "Publish findings automatically",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Save preferences" }));
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({ autoPublishFindings: true }),
    );
  });

  it("shows subscription management and the plan picker for Pro", async () => {
    renderSaasSettings({
      configuration: {
        mode: "automatic",
        reviewPullRequests: true,
        maxReviewTokens: 50_000,
        deepReviewAvailable: true,
      },
      usage: {
        tier: "pro",
        subscribed: true,
        usedTokens: 500_000,
        limitTokens: 20_000_000,
        remainingTokens: 19_500_000,
      },
    });

    expect(screen.getByText("Pro")).toBeVisible();
    expect(
      screen.getByText("20,000,000 managed AI tokens each month for $20 USD."),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Manage subscription" }),
    ).toBeVisible();
    expect(
      screen.getByRole("checkbox", { name: "Review the full pull request" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("checkbox", {
        name: "Publish findings automatically",
      }),
    ).toBeEnabled();
    expect(
      screen.queryByText(/Pull-request review needs a paid plan/),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Change plan" })).toBeVisible();
    expect(screen.getByText(/^You are on Pro\./)).toBeVisible();
    expect(await screen.findByTestId("clerk-pricing-table")).toBeVisible();
  });

  it("describes each plan from the allowances the server enforces", () => {
    renderSaasSettings({
      usage: {
        planLimits: {
          free: 250_000,
          pro: 12_000_000,
          growth: 30_000_000,
          scale: 60_000_000,
          ultra: 125_000_000,
        },
      },
    });

    expect(
      screen.getByText(
        "The free plan includes 250,000 managed AI tokens a month. Paid plans include 12 million tokens a month on Pro ($20), 30 million on Growth ($50), 60 million on Scale ($100), or 125 million on Ultra ($200), priced in USD. You can change or cancel at any time.",
      ),
    ).toBeVisible();
  });

  it("validates and normalizes the token cap before saving", async () => {
    const user = userEvent.setup();
    renderSaasSettings({
      configuration: {
        reviewPullRequests: true,
        deepReviewAvailable: true,
      },
      usage: {
        tier: "pro",
        subscribed: true,
        usedTokens: 0,
        limitTokens: 20_000_000,
        remainingTokens: 20_000_000,
      },
    });

    const tokenCap = screen.getByRole("textbox", {
      name: /Tokens per review/,
    });
    await user.type(tokenCap, "1.5");
    expect(screen.getByText(/Enter a whole number of tokens/)).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Save preferences" }),
    ).toBeDisabled();

    await user.clear(tokenCap);
    await user.type(tokenCap, "25000");
    await user.click(screen.getByRole("button", { name: "Save preferences" }));
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({ maxReviewTokens: 25_000 }),
    );
  });

  it("disables the shared form and save action while saving", () => {
    mocks.savePending = true;
    renderSaasSettings({
      configuration: {
        reviewPullRequests: true,
        maxReviewTokens: 50_000,
        deepReviewAvailable: true,
      },
      usage: {
        tier: "pro",
        subscribed: true,
        usedTokens: 0,
        limitTokens: 20_000_000,
        remainingTokens: 20_000_000,
      },
    });

    expect(
      screen.getByRole("combobox", { name: /Assistance timing/ }),
    ).toBeDisabled();
    expect(
      screen.getByRole("checkbox", { name: "Review the full pull request" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("checkbox", {
        name: "Publish findings automatically",
      }),
    ).toBeDisabled();
    expect(
      screen.getByRole("textbox", { name: /Tokens per review/ }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Save preferences" }),
    ).toBeDisabled();
  });
});
