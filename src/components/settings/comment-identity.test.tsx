// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommentIdentity } from "./comment-identity";

const {
  connectMutate,
  disconnectOnSuccess,
  identityQuery,
  saveMutate,
  identityData,
} = vi.hoisted(() => ({
  connectMutate: vi.fn(),
  identityQuery: { isPending: false, isFetching: false, loaded: true },
  disconnectOnSuccess: {
    current: undefined as
      | ((result: { remoteRevokeComplete: boolean }) => void | Promise<void>)
      | undefined,
  },
  saveMutate: vi.fn(),
  identityData: {
    publishAsSelf: false,
    connections: [
      {
        connectionId: "connection-1",
        provider: "github" as const,
        displayName: "Acme GitHub",
        credentialKind: "github_app",
        identity: null as null | { displayLogin: string },
      },
    ],
  },
}));

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast,
}));

vi.mock("~/lib/hosted-provider-authorization", async (original) => ({
  ...(await original<object>()),
  startHostedProviderAuthorization: vi.fn(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      provider: { commentIdentity: { invalidate: vi.fn() } },
    }),
    provider: {
      commentIdentity: {
        useQuery: () => ({
          data: identityQuery.loaded ? identityData : undefined,
          isPending: identityQuery.isPending,
          isFetching: identityQuery.isFetching,
        }),
      },
      saveCommentIdentity: {
        useMutation: () => ({ isPending: false, mutate: saveMutate }),
      },
      disconnectPersonalCredential: {
        useMutation: (options: {
          onSuccess?: (result: { remoteRevokeComplete: boolean }) => void;
        }) => {
          disconnectOnSuccess.current = options.onSuccess;
          return { isPending: false, mutate: vi.fn() };
        },
      },
      connectPersonalCredential: {
        useMutation: () => ({
          isPending: false,
          mutate: connectMutate,
          error: null,
          reset: vi.fn(),
        }),
      },
    },
  },
}));

afterEach(() => {
  cleanup();
  saveMutate.mockReset();
  connectMutate.mockReset();
  Object.assign(identityQuery, {
    isPending: false,
    isFetching: false,
    loaded: true,
  });
  toast.error.mockReset();
  toast.success.mockReset();
  toast.warning.mockReset();
  identityData.publishAsSelf = false;
  identityData.connections.splice(1);
  const firstConnection = identityData.connections[0];
  if (firstConnection) firstConnection.identity = null;
});

describe("CommentIdentity", () => {
  it("shows a placeholder while a new connection's identity loads", () => {
    Object.assign(identityQuery, { isFetching: true });
    render(<CommentIdentity localMode connectionId="connection-new" />);

    expect(
      screen.getByRole("status", { name: "Loading provider identity" }),
    ).toBeInTheDocument();
  });

  it("verifies a personal token once and returns focus when closed", async () => {
    render(<CommentIdentity localMode connectionId="connection-1" />);
    await userEvent.click(
      screen.getByRole("button", { name: "Connect account" }),
    );
    const opener = screen.getByRole("button", { name: "Connect my account" });
    await userEvent.click(opener);

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("The token needs");
    await userEvent.type(
      screen.getByLabelText(/Personal access token/),
      " personal-token ",
    );
    await userEvent.dblClick(
      screen.getByRole("button", { name: "Verify & connect" }),
    );
    expect(connectMutate).toHaveBeenCalledTimes(1);
    expect(connectMutate).toHaveBeenCalledWith({
      connectionId: "connection-1",
      accessToken: "personal-token",
    });

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("saves the publish-as-myself preference", async () => {
    render(<CommentIdentity localMode connectionId="connection-1" />);

    await userEvent.click(
      screen.getByRole("button", { name: "Connect account" }),
    );
    await userEvent.click(screen.getByRole("radio", { name: /^My account/ }));

    expect(saveMutate).toHaveBeenCalledWith({ publishAsSelf: true });
  });

  it("keeps setup hidden until needed and scopes it to the selected connection", async () => {
    const firstConnection = identityData.connections[0];
    if (!firstConnection) throw new Error("Missing test connection");
    identityData.connections.push({
      ...firstConnection,
      connectionId: "connection-2",
      displayName: "Other GitHub",
    });
    const { rerender } = render(
      <CommentIdentity localMode connectionId="connection-1" />,
    );
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.queryByText("Other GitHub")).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Connect account" }),
    );
    expect(
      screen.queryByRole("button", { name: "Connect my account" }),
    ).toBeVisible();
    expect(saveMutate).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Your preference applies to all connections/),
    ).toBeVisible();
    identityData.publishAsSelf = true;
    rerender(<CommentIdentity localMode connectionId="connection-1" />);
    expect(screen.getByText(/Connect your account to approve/)).toBeVisible();
    expect(screen.getByText(/1 other connection also needs/)).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: "Connect my account" }),
    );
    expect(screen.getByRole("dialog")).toHaveTextContent("Acme GitHub");
    expect(screen.getByLabelText(/Personal access token/)).toHaveAttribute(
      "type",
      "password",
    );
  });

  it("warns when disconnect cannot confirm remote revocation", async () => {
    render(<CommentIdentity localMode connectionId="connection-1" />);

    await disconnectOnSuccess.current?.({ remoteRevokeComplete: false });

    expect(toast.warning).toHaveBeenCalledWith(
      expect.stringMatching(/could not confirm revocation/),
    );
  });
  it("allows replacing a personal token while keeping shared comments", async () => {
    const connection = identityData.connections[0];
    if (!connection) throw new Error("Missing test connection");
    connection.identity = { displayLogin: "reviewer" };
    render(<CommentIdentity localMode connectionId="connection-1" />);
    await userEvent.click(screen.getByRole("button", { name: "Change" }));
    await userEvent.click(
      screen.getByRole("button", { name: "Update my token" }),
    );
    expect(screen.getByRole("dialog")).toHaveTextContent("Acme GitHub");
    expect(saveMutate).not.toHaveBeenCalled();
  });
});
