// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHostedProviderAuthorization } from "~/lib/hosted-provider-authorization";
import type { Connection, ImportedRepository } from "./provider-common";
import { ProviderSettings } from "./provider-settings";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

const mocks = vi.hoisted(() => ({
  commentIdentityInvalidate: vi.fn(),
  exportData: vi.fn(),
  intakePreview: undefined as unknown,
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("~/components/settings/repository-data", () => ({
  useRepositoryExport: () => ({ pending: false, exportData: mocks.exportData }),
}));

vi.mock("~/lib/hosted-provider-authorization", async (original) => ({
  ...(await original<object>()),
  startHostedProviderAuthorization: vi.fn(),
}));

vi.mock("~/components/page-container", () => ({
  PageContainer: ({ children }: { children: ReactNode }) => (
    <main>{children}</main>
  ),
}));

vi.mock("~/components/settings/provider-rail", () => ({
  ProviderRail: ({
    repositories,
    onSelect,
  }: {
    repositories: { id: string; name: string }[];
    onSelect: (selection: { kind: "repository"; id: string }) => void;
  }) => (
    <nav aria-label="Connections">
      {repositories.map((repository) => (
        <button
          key={repository.id}
          type="button"
          onClick={() => onSelect({ kind: "repository", id: repository.id })}
        >
          Select {repository.name}
        </button>
      ))}
    </nav>
  ),
}));

vi.mock("~/components/settings/comment-identity", () => ({
  CommentIdentity: () => null,
}));

vi.mock("~/components/settings/connection-detail", () => ({
  ConnectionDetail: ({
    authorizationPending,
    connection,
    onImported,
    onReauthorize,
  }: {
    authorizationPending: boolean;
    connection: { displayName: string };
    onImported: (repository: unknown) => void;
    onReauthorize: () => void;
  }) => (
    <section aria-label={`Connection ${connection.displayName}`}>
      <button
        type="button"
        disabled={authorizationPending}
        data-pending={authorizationPending}
        onClick={onReauthorize}
      >
        Reconnect
      </button>
      <button
        type="button"
        onClick={() =>
          onImported({
            ...importedRepository,
            id: "repository-2",
            name: "api",
          })
        }
      >
        Import api
      </button>
    </section>
  ),
}));

vi.mock("~/components/settings/repository-detail", () => ({
  RepositoryDetail: ({
    repository,
    onRemove,
    onRequestIntakeChange,
  }: {
    repository: { name: string };
    onRemove: () => void;
    onRequestIntakeChange: (mode: "all" | "assigned" | "manual") => void;
  }) => (
    <section aria-label={`Repository ${repository.name}`}>
      <button type="button" onClick={() => onRequestIntakeChange("all")}>
        Every open PR
      </button>
      <button type="button" onClick={onRemove}>
        Remove repository
      </button>
    </section>
  ),
}));

vi.mock("~/components/settings/provider-connection-form", () => ({
  ConnectionFormDialog: ({
    onConnected,
  }: {
    onConnected: (connection: Connection, replaced: boolean) => void;
  }) => (
    <button
      type="button"
      onClick={() =>
        onConnected(
          { ...connection, id: "connection-2", displayName: "New GitLab" },
          false,
        )
      }
    >
      Finish connecting
    </button>
  ),
}));

vi.mock("~/components/ui/confirmation-dialog", () => ({
  ConfirmationDialog: ({
    title,
    description,
  }: {
    title: string;
    description: ReactNode;
  }) => (
    <div role="dialog" aria-label={title}>
      {description}
    </div>
  ),
}));

vi.mock("~/trpc/react", () => ({
  api: (() => {
    const invalidate = vi.fn();
    /** Creates the inert mutation shape used outside this focused flow. */
    const mutation = () => ({ isPending: false, mutate: vi.fn() });
    return {
      useUtils: () => ({
        provider: {
          listConnections: { invalidate },
          listImportedRepositories: { invalidate },
          listAvailableRepositories: { invalidate },
          listUnimportedPullRequests: { invalidate },
          listOpenPullRequests: { invalidate },
          commentIdentity: { invalidate: mocks.commentIdentityInvalidate },
        },
        workspace: { guidance: { invalidate } },
      }),
      provider: {
        previewRepositoryIntake: {
          useQuery: () => ({
            data: mocks.intakePreview,
            error: undefined,
            isError: false,
            isLoading: false,
          }),
        },
        disconnect: { useMutation: mutation },
        deleteRepositoryData: { useMutation: mutation },
        reconcileRepositoryIntake: { useMutation: mutation },
        updateRepositoryIntake: { useMutation: mutation },
      },
    };
  })(),
}));

const connection = {
  id: "connection-1",
  provider: "github",
  credentialKind: "github_app",
  credentialStatus: "active",
  displayName: "Acme GitHub",
  baseUrl: null,
} as Connection;

const importedRepository = {
  id: "repository-1",
  connectionId: "connection-1",
  provider: "github",
  owner: "acme",
  name: "web",
  reviewIntakeMode: "manual",
  sourceRetentionDays: 30,
  sourceRetentionSnapshots: 5,
} as ImportedRepository;

afterEach(() => {
  cleanup();
  mocks.commentIdentityInvalidate.mockReset();
  mocks.intakePreview = undefined;
  vi.mocked(toast.success).mockReset();
  vi.mocked(startHostedProviderAuthorization).mockReset();
  vi.mocked(toast.error).mockReset();
});

describe("ProviderSettings hosted authorization", () => {
  it("starts the managed redirect flow and keeps the connection action pending", async () => {
    vi.mocked(startHostedProviderAuthorization).mockReturnValue(
      new Promise(() => undefined),
    );
    render(
      <ProviderSettings
        initialConnections={[connection]}
        initialRepositories={[]}
        localMode={false}
        retentionLimits={{ days: 30, snapshots: 5 }}
      />,
    );

    const reconnect = screen.getByRole("button", { name: "Reconnect" });
    await userEvent.click(reconnect);

    expect(startHostedProviderAuthorization).toHaveBeenCalledWith(
      "github",
      "/settings/providers",
    );
    expect(reconnect).toBeDisabled();
    expect(reconnect).toHaveAttribute("data-pending", "true");
  });

  it("restores the action and shows the helper error after a failed start", async () => {
    vi.mocked(startHostedProviderAuthorization).mockRejectedValue(
      new Error("GitHub authorization unavailable"),
    );
    render(
      <ProviderSettings
        initialConnections={[connection]}
        initialRepositories={[]}
        localMode={false}
        retentionLimits={{ days: 30, snapshots: 5 }}
      />,
    );

    const reconnect = screen.getByRole("button", { name: "Reconnect" });
    await userEvent.click(reconnect);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        "GitHub authorization unavailable",
      );
      expect(reconnect).toBeEnabled();
      expect(reconnect).toHaveAttribute("data-pending", "false");
    });
  });
});

describe("ProviderSettings console", () => {
  /** Renders the console with the given connections and repositories. */
  function renderSettings(
    connections: Connection[],
    repositories: ImportedRepository[] = [],
  ) {
    return render(
      <ProviderSettings
        initialConnections={connections}
        initialRepositories={repositories}
        localMode
        retentionLimits={{ days: 30, snapshots: 5 }}
      />,
    );
  }

  it("describes each provider when nothing is connected yet", () => {
    renderSettings([]);

    for (const name of ["GitHub", "GitLab", "Azure DevOps"]) {
      expect(
        screen.getByRole("heading", { level: 3, name }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: `Connect ${name}` }),
      ).toBeInTheDocument();
    }
  });

  it("refreshes provider identities after a new connection is saved", async () => {
    renderSettings([]);

    await userEvent.click(
      screen.getByRole("button", { name: "Connect GitLab" }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Finish connecting" }),
    );

    expect(mocks.commentIdentityInvalidate).toHaveBeenCalled();
    expect(
      screen.getByRole("region", { name: "Connection New GitLab" }),
    ).toBeInTheDocument();
  });

  it("keeps the connection open after adding a repository and offers to open it", async () => {
    renderSettings([connection]);

    await userEvent.click(screen.getByRole("button", { name: "Import api" }));

    expect(
      screen.getByRole("region", { name: "Connection Acme GitHub" }),
    ).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith(
      "Added acme/api",
      expect.objectContaining({
        action: expect.objectContaining({ label: "Open" }),
      }),
    );
    const options = vi.mocked(toast.success).mock.calls[0]?.[1];
    const action = options?.action as { onClick: () => void } | undefined;
    act(() => action?.onClick());
    expect(
      screen.getByRole("region", { name: "Repository api" }),
    ).toBeInTheDocument();
  });

  it("lists the pull requests an intake change would pick up", async () => {
    mocks.intakePreview = {
      matched: 12,
      alreadyPrepared: 1,
      newReviews: 11,
      keptRemoved: 0,
      pullRequests: [
        { number: 7, title: "Add billing export", outcome: "new" },
        { number: 5, title: "Fix login redirect", outcome: "prepared" },
      ],
    };
    renderSettings([connection], [importedRepository]);

    await userEvent.click(screen.getByRole("button", { name: "Select web" }));
    await userEvent.click(
      screen.getByRole("button", { name: "Every open PR" }),
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("12 pull requests match");
    const items = within(
      within(dialog).getByRole("list", { name: "Matching pull requests" }),
    ).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "#7Add billing exportNew review",
      "#5Fix login redirectAlready prepared",
    ]);
    expect(dialog).toHaveTextContent("+10 more");
  });

  it("uses the singular when one pull request matches", async () => {
    mocks.intakePreview = {
      matched: 1,
      alreadyPrepared: 0,
      newReviews: 1,
      keptRemoved: 0,
      pullRequests: [{ number: 3, title: "Bump deps", outcome: "new" }],
    };
    renderSettings([connection], [importedRepository]);

    await userEvent.click(screen.getByRole("button", { name: "Select web" }));
    await userEvent.click(
      screen.getByRole("button", { name: "Every open PR" }),
    );

    expect(screen.getByRole("dialog")).toHaveTextContent(
      "1 pull request matches",
    );
    expect(screen.getByRole("dialog")).not.toHaveTextContent("more");
  });

  it("offers a data export before a repository is removed", async () => {
    renderSettings([connection], [importedRepository]);

    await userEvent.click(screen.getByRole("button", { name: "Select web" }));
    await userEvent.click(
      screen.getByRole("button", { name: "Remove repository" }),
    );
    await userEvent.click(
      within(
        screen.getByRole("dialog", { name: "Remove acme/web?" }),
      ).getByRole("button", { name: "Export review data first" }),
    );

    expect(mocks.exportData).toHaveBeenCalled();
  });
});

describe("ProviderSettings return to an import", () => {
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("offers the way back to the pull request that needed this repository", async () => {
    const importPath =
      "/review/import?url=https%3A%2F%2Fgithub.com%2Fa%2Fb%2Fpull%2F7";
    window.history.replaceState(
      null,
      "",
      `/settings/providers?returnTo=${encodeURIComponent(importPath)}`,
    );
    vi.mocked(startHostedProviderAuthorization).mockReturnValue(
      new Promise(() => undefined),
    );
    render(
      <ProviderSettings
        initialConnections={[connection]}
        initialRepositories={[]}
        localMode={false}
        retentionLimits={{ days: 30, snapshots: 5 }}
      />,
    );

    expect(
      await screen.findByRole("link", { name: /Continue to pull request/ }),
    ).toHaveAttribute("href", importPath);
    await userEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(startHostedProviderAuthorization).toHaveBeenCalledWith(
      "github",
      `/settings/providers?returnTo=${encodeURIComponent(importPath)}`,
    );
  });

  it("ignores a return path outside the import flow", () => {
    window.history.replaceState(
      null,
      "",
      `/settings/providers?returnTo=${encodeURIComponent("https://evil.example")}`,
    );
    render(
      <ProviderSettings
        initialConnections={[connection]}
        initialRepositories={[]}
        localMode={false}
        retentionLimits={{ days: 30, snapshots: 5 }}
      />,
    );
    expect(
      screen.queryByRole("link", { name: /Continue to pull request/ }),
    ).toBeNull();
  });
});
