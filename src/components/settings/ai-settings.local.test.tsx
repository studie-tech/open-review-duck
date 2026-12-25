// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalAiSettings } from "./ai-settings.local";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  savePreferences: vi.fn(),
  test: vi.fn(),
  toastError: vi.fn(),
  savePending: false,
  preferencesPending: false,
}));

type LocalConfiguration = ComponentProps<
  typeof LocalAiSettings
>["initialConfiguration"];

const configuredLocalAi: LocalConfiguration = {
  canEditPrompts: false,
  mode: "on_demand",
  managedModel: "gpt-4.1-mini",
  managedModels: ["gpt-4.1-mini"],
  reviewPullRequests: true,
  autoPublishFindings: false,
  publishReviewSummary: false,
  maxReviewTokens: null,
  deepReviewAvailable: true,
  ready: true,
  configuration: {
    provider: "openai",
    model: "gpt-4.1-mini",
    baseUrl: "https://api.openai.com/v1",
    useManagedModels: false,
    hasApiKey: true,
    hasHeaders: false,
  },
};

/** Builds a local AI configuration with only the relevant test variation. */
function localConfiguration(
  overrides: Partial<LocalConfiguration> = {},
): LocalConfiguration {
  return { ...configuredLocalAi, ...overrides };
}

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

vi.mock("sonner", () => ({
  toast: { error: mocks.toastError, success: vi.fn() },
}));

vi.mock("./ai-prompt-editor", () => ({
  AiPromptEditor: () => <div>Model prompts</div>,
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      ai: { configuration: { invalidate: vi.fn() } },
      workspace: { guidance: { invalidate: vi.fn() } },
    }),
    ai: {
      testConfiguration: {
        useMutation: () => ({
          mutateAsync: mocks.test,
          isPending: false,
        }),
      },
      saveConfiguration: {
        useMutation: () => ({
          mutate: mocks.save,
          isPending: mocks.savePending,
        }),
      },
      savePreferences: {
        useMutation: () => ({
          mutate: mocks.savePreferences,
          isPending: mocks.preferencesPending,
        }),
      },
    },
  },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.test.mockReset();
  mocks.savePending = false;
  mocks.preferencesPending = false;
});

/** A successful connection test result. */
function verified(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    model: "gpt-4.1-mini",
    modelVerified: true,
    credentials: "verified",
    latencyMs: 42,
    ...overrides,
  };
}

describe("LocalAiSettings", () => {
  it("renders the provider and preference cards with the saved connection", () => {
    render(<LocalAiSettings initialConfiguration={localConfiguration()} />);

    expect(
      screen.getByRole("heading", { name: "AI that supports your judgment" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Model provider" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Assistant preferences" }),
    ).toBeVisible();
    expect(screen.getByText(/save on their own/i)).toBeVisible();
    expect(screen.getByText("OpenAI · gpt-4.1-mini")).toBeVisible();
    expect(screen.getByText("Connected")).toBeVisible();
    expect(screen.getByText("No unsaved changes")).toBeVisible();
    expect(
      screen.getByRole("checkbox", { name: "Review the full pull request" }),
    ).toBeEnabled();
    expect(screen.queryByText(/monthly plan tokens/)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Test connection" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Save & use model" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Save preferences" }),
    ).toBeDisabled();
    expect(screen.queryByText("Model prompts")).not.toBeInTheDocument();
  });

  it("names a custom provider by its ID rather than as Custom", () => {
    render(
      <LocalAiSettings
        initialConfiguration={localConfiguration({
          configuration: {
            provider: "settings-gateway",
            model: "gateway-model",
            baseUrl: "https://gateway.example/v1",
            useManagedModels: false,
            hasApiKey: false,
            hasHeaders: false,
          },
        })}
      />,
    );

    expect(screen.getByText("settings-gateway · gateway-model")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Provider" })).toHaveValue(
      "custom",
    );
    expect(screen.getByLabelText("Provider ID")).toHaveValue(
      "settings-gateway",
    );
  });

  it("shows the prompt editor for an administrator", () => {
    render(
      <LocalAiSettings
        initialConfiguration={localConfiguration({ canEditPrompts: true })}
      />,
    );

    expect(screen.getByText("Model prompts")).toBeVisible();
  });

  it("starts with no provider selected when none is saved", () => {
    render(
      <LocalAiSettings
        initialConfiguration={localConfiguration({
          managedModel: "",
          managedModels: [""],
          reviewPullRequests: false,
          deepReviewAvailable: false,
          configuration: null,
        })}
      />,
    );

    expect(screen.getByText("No provider saved")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Provider" })).toHaveValue("");
    expect(
      screen.getByRole("option", { name: "Select a provider" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Test connection" }),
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
      screen.getByText("This deployment cannot run a pull-request review."),
    ).toBeVisible();
  });

  it("guides Bedrock and Azure AI Foundry OpenAI-compatible setup", async () => {
    const user = userEvent.setup();
    render(
      <LocalAiSettings
        initialConfiguration={localConfiguration({
          managedModel: "",
          managedModels: [""],
          configuration: null,
        })}
      />,
    );

    const provider = screen.getByRole("combobox", { name: "Provider" });
    await user.selectOptions(provider, "bedrock");
    expect(
      screen.getByPlaceholderText(
        "https://bedrock-runtime.<region>.amazonaws.com/openai/v1",
      ),
    ).toBeVisible();
    expect(screen.getByLabelText("Amazon Bedrock API key")).toHaveAttribute(
      "type",
      "password",
    );
    expect(screen.getByText(/model's AWS Region/)).toBeVisible();

    await user.selectOptions(provider, "azure_foundry");
    expect(
      screen.getByPlaceholderText(
        "https://<resource>.openai.azure.com/openai/v1",
      ),
    ).toBeVisible();
    expect(screen.getByPlaceholderText("Deployment name")).toBeVisible();
    expect(screen.getByLabelText("Foundry resource API key")).toHaveAttribute(
      "type",
      "password",
    );
    expect(
      screen.getByText(
        /deployment name, not the catalog model ID.*supports Chat Completions/,
      ),
    ).toBeVisible();
  });

  it("saves preferences on their own, without a provider test", async () => {
    const user = userEvent.setup();
    render(<LocalAiSettings initialConfiguration={localConfiguration()} />);

    await user.selectOptions(
      screen.getByRole("combobox", { name: /Assistance timing/ }),
      "off",
    );
    const tokenCap = screen.getByRole("textbox", {
      name: /Tokens per review/,
    });
    await user.type(tokenCap, "12.5");
    expect(screen.getByText(/Enter a whole number of tokens/)).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Save preferences" }),
    ).toBeDisabled();

    await user.clear(tokenCap);
    await user.type(tokenCap, "12345");
    expect(screen.getByText("Unsaved changes")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Save preferences" }));

    expect(mocks.test).not.toHaveBeenCalled();
    expect(mocks.savePreferences).toHaveBeenCalledWith({
      mode: "off",
      reviewPullRequests: true,
      autoPublishFindings: false,
      publishReviewSummary: false,
      maxReviewTokens: 12_345,
    });
  });

  it("tests and saves only the connection", async () => {
    const user = userEvent.setup();
    mocks.test.mockResolvedValueOnce(verified({ model: "gpt-4.1" }));
    render(<LocalAiSettings initialConfiguration={localConfiguration()} />);

    await user.selectOptions(
      screen.getByRole("combobox", { name: /Assistance timing/ }),
      "automatic",
    );
    const model = screen.getByRole("textbox", { name: "Model" });
    await user.clear(model);
    await user.type(model, "gpt-4.1 ");
    expect(screen.getByRole("status")).toHaveTextContent("Unsaved changes");
    await user.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save & use model" }),
      ).toBeEnabled(),
    );
    expect(
      screen.getByText(/Authenticated and found the selected model in 42 ms/),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Save & use model" }));
    expect(mocks.save).toHaveBeenCalledWith({
      provider: "openai",
      model: "gpt-4.1",
      apiKey: undefined,
      clearApiKey: false,
      clearHeaders: false,
      headers: {},
      baseUrl: "https://api.openai.com/v1",
      useManagedModels: false,
    });
  });

  it("says when a provider's public model list leaves the key unchecked", async () => {
    const user = userEvent.setup();
    mocks.test.mockResolvedValueOnce(verified({ credentials: "unchecked" }));
    render(<LocalAiSettings initialConfiguration={localConfiguration()} />);

    await user.type(screen.getByLabelText(/OpenAI API key/), "new-key");
    await user.click(screen.getByRole("button", { name: "Test connection" }));

    expect(await screen.findByText(/lists models without a key/)).toBeVisible();
    expect(screen.queryByText(/Authenticated/)).not.toBeInTheDocument();
  });

  it("shows a failed test beside the buttons and announces it", async () => {
    const user = userEvent.setup();
    mocks.test.mockResolvedValueOnce({
      ok: false,
      error: "The provider rejected the credentials (HTTP 401).",
    });
    render(<LocalAiSettings initialConfiguration={localConfiguration()} />);

    await user.type(screen.getByLabelText(/OpenAI API key/), "wrong-key");
    await user.click(screen.getByRole("button", { name: "Test connection" }));

    const status = await screen.findByRole("status");
    await waitFor(() => expect(status).toHaveTextContent("Connection failed"));
    expect(status).toHaveTextContent("rejected the credentials");
    expect(mocks.toastError).toHaveBeenCalledWith("Connection failed", {
      description: "The provider rejected the credentials (HTTP 401).",
    });
    expect(
      screen.getByRole("button", { name: "Save & use model" }),
    ).toBeDisabled();
  });

  it("requires a key for hosted presets before testing", async () => {
    const user = userEvent.setup();
    render(
      <LocalAiSettings
        initialConfiguration={localConfiguration({ configuration: null })}
      />,
    );

    await user.selectOptions(
      screen.getByRole("combobox", { name: "Provider" }),
      "openrouter",
    );
    await user.type(screen.getByRole("textbox", { name: "Model" }), "x/y");

    expect(screen.getByText("Enter the OpenRouter API key.")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Test connection" }),
    ).toBeDisabled();
  });

  it("restores the saved connection when switching back to its preset", async () => {
    const user = userEvent.setup();
    render(
      <LocalAiSettings
        initialConfiguration={localConfiguration({
          configuration: {
            provider: "settings-gateway",
            model: "gateway-model",
            baseUrl: "https://gateway.example/v1",
            useManagedModels: false,
            hasApiKey: true,
            hasHeaders: false,
          },
        })}
      />,
    );
    const provider = screen.getByRole("combobox", { name: "Provider" });

    await user.selectOptions(provider, "openai");
    expect(screen.getByRole("textbox", { name: "Model" })).toHaveValue("");
    await user.type(screen.getByRole("textbox", { name: "Model" }), "gpt-x");
    await user.selectOptions(provider, "custom");

    expect(screen.getByLabelText("Provider ID")).toHaveValue(
      "settings-gateway",
    );
    expect(screen.getByRole("textbox", { name: "Model" })).toHaveValue(
      "gateway-model",
    );
    expect(screen.getByText("A key is already stored")).toBeVisible();
    expect(screen.getByText("No unsaved changes")).toBeVisible();

    await user.selectOptions(provider, "openai");
    expect(screen.getByRole("textbox", { name: "Model" })).toHaveValue("gpt-x");
  });

  it("labels the remove-key checkbox and toggles it from its text", async () => {
    const user = userEvent.setup();
    render(<LocalAiSettings initialConfiguration={localConfiguration()} />);

    await user.click(screen.getByText("Remove the stored key when saving"));

    expect(
      screen.getByRole("checkbox", {
        name: "Remove the stored key when saving",
      }),
    ).toBeChecked();
  });

  it("keeps phone keyboards from altering identifiers", () => {
    render(<LocalAiSettings initialConfiguration={localConfiguration()} />);

    const model = screen.getByRole("textbox", { name: "Model" });
    expect(model).toHaveAttribute("autocapitalize", "none");
    expect(model).toHaveAttribute("autocorrect", "off");
    expect(model).toHaveAttribute("spellcheck", "false");
    expect(screen.getByLabelText("Base URL")).toHaveAttribute("type", "url");
  });

  it("explains an invalid custom provider ID", async () => {
    const user = userEvent.setup();
    render(
      <LocalAiSettings
        initialConfiguration={localConfiguration({ configuration: null })}
      />,
    );

    await user.selectOptions(
      screen.getByRole("combobox", { name: "Provider" }),
      "custom",
    );
    await user.type(screen.getByLabelText("Provider ID"), "My Provider");

    expect(screen.getByLabelText("Provider ID")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(
      screen.getAllByText(/Use lowercase letters, digits/).length,
    ).toBeGreaterThan(0);
  });

  it("asks before leaving with unsaved edits", async () => {
    const user = userEvent.setup();
    render(
      <>
        <a href="/dashboard">Dashboard</a>
        <LocalAiSettings initialConfiguration={localConfiguration()} />
      </>,
    );

    await user.selectOptions(
      screen.getByRole("combobox", { name: /Assistance timing/ }),
      "automatic",
    );
    await user.click(screen.getByRole("link", { name: "Dashboard" }));

    expect(
      screen.getByRole("heading", { name: "Leave without saving?" }),
    ).toBeInTheDocument();
  });

  it("counts an edited preset base URL as unsaved before any provider is saved", async () => {
    const user = userEvent.setup();
    render(
      <LocalAiSettings
        initialConfiguration={localConfiguration({ configuration: null })}
      />,
    );

    await user.selectOptions(
      screen.getByRole("combobox", { name: "Provider" }),
      "ollama",
    );
    expect(screen.getByText("Not ready to test")).toBeVisible();

    const baseUrl = screen.getByRole("textbox", { name: "Base URL" });
    await user.clear(baseUrl);
    await user.type(baseUrl, "http://gpu-box:11434/v1");

    expect(screen.getByText("Unsaved changes")).toBeVisible();
  });

  it("disables preferences while they save", () => {
    mocks.preferencesPending = true;
    render(
      <LocalAiSettings
        initialConfiguration={localConfiguration({
          maxReviewTokens: 10_000,
        })}
      />,
    );

    expect(
      screen.getByRole("combobox", { name: /Assistance timing/ }),
    ).toBeDisabled();
    expect(
      screen.getByRole("textbox", { name: /Tokens per review/ }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Test connection" }),
    ).toBeEnabled();
  });
});
