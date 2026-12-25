// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Connection } from "./provider-common";
import { ConnectionFormDialog } from "./provider-connection-form";

const connectMutate = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      client: { provider: { connect: { mutate: connectMutate } } },
    }),
  },
}));

const existingGitHub = {
  id: "connection-1",
  provider: "github",
  credentialKind: "pat",
  credentialStatus: "active",
  displayName: "Acme GitHub",
  baseUrl: null,
} as Connection;

/** Renders the create dialog in local mode with spies for its callbacks. */
function renderDialog(connections: Connection[] = []) {
  const onClose = vi.fn();
  const onConnected = vi.fn();
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ConnectionFormDialog
        authorizationPending={false}
        connections={connections}
        localMode
        mode={{ kind: "create", provider: "github" }}
        onAuthorize={vi.fn()}
        onClose={onClose}
        onConnected={onConnected}
      />
    </QueryClientProvider>,
  );
  return { onClose, onConnected };
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  connectMutate.mockReset();
  vi.mocked(toast.error).mockReset();
});

describe("ConnectionFormDialog", () => {
  it("offers the providers as one radio group", () => {
    renderDialog();

    expect(screen.getByRole("radio", { name: "GitHub" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "GitLab" })).not.toBeChecked();
    expect(
      screen.getByRole("radio", { name: "Azure DevOps" }),
    ).not.toBeChecked();
  });

  it("asks for a Bitbucket API token and no URL", async () => {
    renderDialog();
    await userEvent.click(screen.getByRole("radio", { name: "Bitbucket" }));

    expect(screen.getByLabelText(/API token/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/URL/)).not.toBeInTheDocument();
  });

  it("explains why the form cannot be submitted yet", async () => {
    renderDialog([existingGitHub]);
    const submit = screen.getByRole("button", { name: "Verify & connect" });

    expect(submit).toBeDisabled();
    expect(submit).toHaveAccessibleDescription("Paste a token to continue.");

    await userEvent.type(
      screen.getByLabelText(/Fine-grained personal access token/),
      "token",
    );
    expect(submit).toHaveAccessibleDescription(
      "Name this connection to tell it apart from your other GitHub connection.",
    );
  });

  it("flags an unusable URL before anything is sent", async () => {
    renderDialog();
    await userEvent.type(
      screen.getByLabelText(/Fine-grained personal access token/),
      "token",
    );
    await userEvent.type(
      screen.getByLabelText(/Enterprise API URL/),
      "ftp://github.example.com",
    );
    await userEvent.tab();

    expect(screen.getByLabelText(/Enterprise API URL/)).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(
      screen.getByText(
        "The URL must start with https:// (or http:// on your network).",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Verify & connect" }),
    ).toBeDisabled();
  });

  it("verifies once per submission and sends a normalized URL", async () => {
    connectMutate.mockReturnValue(new Promise(() => undefined));
    renderDialog();
    await userEvent.type(
      screen.getByLabelText(/Fine-grained personal access token/),
      " token ",
    );
    await userEvent.type(
      screen.getByLabelText(/Enterprise API URL/),
      " HTTPS://GitHub.Example.com/api/v3/ ",
    );

    await userEvent.dblClick(
      screen.getByRole("button", { name: "Verify & connect" }),
    );

    expect(connectMutate).toHaveBeenCalledTimes(1);
    expect(connectMutate.mock.calls[0]?.[0]).toEqual({
      connectionId: undefined,
      provider: "github",
      displayName: undefined,
      accessToken: "token",
      baseUrl: "https://github.example.com/api/v3",
    });
  });

  it("can be cancelled while the provider is still being checked", async () => {
    let signal: AbortSignal | undefined;
    connectMutate.mockImplementation(
      (_input: unknown, options: { signal: AbortSignal }) => {
        signal = options.signal;
        return new Promise(() => undefined);
      },
    );
    const { onClose } = renderDialog();
    await userEvent.type(
      screen.getByLabelText(/Fine-grained personal access token/),
      "token",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Verify & connect" }),
    );

    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toBeEnabled();
    await userEvent.click(cancel);

    expect(signal?.aborted).toBe(true);
    expect(onClose).toHaveBeenCalled();
  });

  it("does not send a submission queued offline once it is cancelled", async () => {
    connectMutate.mockReturnValue(new Promise(() => undefined));
    onlineManager.setOnline(false);
    const { onClose } = renderDialog();
    await userEvent.type(
      screen.getByLabelText(/Fine-grained personal access token/),
      "token",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Verify & connect" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalled();

    onlineManager.setOnline(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(connectMutate).not.toHaveBeenCalled();
  });

  it("reports a failed verification once, inside the dialog", async () => {
    connectMutate.mockRejectedValue(
      new Error("This token is already connected as “Acme GitHub”."),
    );
    const { onConnected } = renderDialog();
    await userEvent.type(
      screen.getByLabelText(/Fine-grained personal access token/),
      "token",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Verify & connect" }),
    );

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "This token is already connected as “Acme GitHub”.",
      ),
    );
    expect(toast.error).not.toHaveBeenCalled();
    expect(onConnected).not.toHaveBeenCalled();
  });
});
