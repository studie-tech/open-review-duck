// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsOverview } from "./settings-overview";

type Props = ComponentProps<typeof SettingsOverview>;

afterEach(cleanup);

const connection: Props["connections"][number] = {
  id: "connection-1",
  provider: "github",
  displayName: "Acme GitHub",
  baseUrl: "https://github.acme.test/api/v3",
  credentialKind: "personal_access_token",
  credentialStatus: "active",
  createdAt: new Date("2026-08-01T00:00:00Z"),
};

/** Builds one imported repository for the given connection. */
function repository(
  overrides: Partial<Props["repositories"][number]> = {},
): Props["repositories"][number] {
  return {
    id: "repository-1",
    externalId: "1",
    owner: "acme",
    name: "web",
    provider: "github",
    connectionName: "Acme GitHub",
    credentialKind: "personal_access_token",
    connectionId: "connection-1",
    webUrl: "https://github.acme.test/acme/web",
    reviewIntakeMode: "all",
    intakeLastAttemptAt: null,
    intakeLastReconciledAt: null,
    intakeLastError: null,
    ...overrides,
  } as Props["repositories"][number];
}

describe("SettingsOverview", () => {
  it("asks an empty local workspace to connect a provider and set up AI", () => {
    render(
      <SettingsOverview
        localMode
        agentTokens={[]}
        digest={null}
        connections={[]}
        repositories={[]}
        aiConfiguration={
          { mode: "on_demand", configuration: null } as Props["aiConfiguration"]
        }
      />,
    );

    const providers = screen.getByRole("region", { name: "Code providers" });
    expect(within(providers).getByText("Not connected")).toBeVisible();
    expect(
      within(providers).getByRole("link", { name: /Connect a provider/ }),
    ).toHaveAttribute("href", "/settings/providers");
    const ai = screen.getByRole("region", { name: "AI assistant" });
    expect(within(ai).getByText("Setup")).toBeVisible();
    expect(within(ai).getByRole("link", { name: /Set up AI/ })).toHaveAttribute(
      "href",
      "/settings/ai",
    );
  });

  it("summarizes connections and flags the ones that need attention", () => {
    render(
      <SettingsOverview
        localMode
        agentTokens={[]}
        digest={null}
        connections={[
          connection,
          {
            ...connection,
            id: "connection-2",
            displayName: "Revoked GitLab",
            provider: "gitlab",
            baseUrl: null,
            credentialStatus: "revoked",
          },
        ]}
        repositories={[
          repository(),
          repository({ id: "repository-2", intakeLastError: "Rate limited" }),
        ]}
      />,
    );

    const providers = screen.getByRole("region", { name: "Code providers" });
    expect(
      within(providers).getByText("2 connections · 2 repositories"),
    ).toBeVisible();
    expect(within(providers).getByText("2 need attention")).toBeVisible();
    expect(
      within(providers).getByText("GitHub · github.acme.test · 2 repositories"),
    ).toBeVisible();
    expect(within(providers).getByText("Intake error")).toBeVisible();
    expect(within(providers).getByText("Reconnect")).toBeVisible();
  });

  it("names the configured local model by its provider", () => {
    render(
      <SettingsOverview
        localMode
        agentTokens={[]}
        digest={null}
        connections={[connection]}
        repositories={[repository()]}
        aiConfiguration={
          {
            mode: "automatic",
            configuration: {
              provider: "azure_foundry",
              model: "review-deployment",
              useManagedModels: false,
            },
          } as Props["aiConfiguration"]
        }
      />,
    );

    const ai = screen.getByRole("region", { name: "AI assistant" });
    expect(within(ai).getByText("Connected")).toBeVisible();
    expect(within(ai).getByText("Automatic")).toBeVisible();
    expect(
      within(ai).getByText("Azure AI Foundry · review-deployment"),
    ).toBeVisible();
  });

  it("shows managed plan usage on SaaS instead of model setup", () => {
    render(
      <SettingsOverview
        localMode={false}
        agentTokens={[]}
        digest={null}
        connections={[connection]}
        repositories={[repository()]}
        aiPlanUsage={{
          tier: "pro",
          subscribed: true,
          usedTokens: 25_000,
          settledTokens: 25_000,
          runningTokens: 0,
          activeJobs: 0,
          limitTokens: 100_000,
          remainingTokens: 75_000,
          resetsAt: new Date("2026-09-01T00:00:00Z"),
          planLimits: {
            free: 100_000,
            pro: 20_000_000,
            growth: 60_000_000,
            scale: 200_000_000,
            ultra: 1_000_000_000,
          },
        }}
      />,
    );

    const ai = screen.getByRole("region", { name: "AI assistant" });
    expect(within(ai).getByText("Pro plan")).toBeVisible();
    expect(within(ai).getByText("25k of 100k tokens used")).toBeVisible();
    expect(within(ai).queryByText("Set up AI")).not.toBeInTheDocument();
    expect(
      within(ai).getByRole("progressbar", { name: "Monthly AI token usage" }),
    ).toHaveAttribute("aria-valuenow", "25000");
  });

  it("names the coding agents that have access", () => {
    render(
      <SettingsOverview
        localMode
        agentTokens={[
          {
            id: "token-1",
            label: "Work laptop",
            createdAt: new Date(),
            lastUsedAt: null,
          },
        ]}
        digest={null}
        connections={[]}
        repositories={[]}
      />,
    );
    const agents = screen.getByRole("region", { name: "Coding agents" });
    expect(
      within(agents).getByText("Access with 1 token: Work laptop"),
    ).toBeVisible();
    expect(
      within(agents).getByRole("link", { name: "Manage access" }),
    ).toHaveAttribute("href", "/settings/agents");
  });
});
