// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScanSettings } from "./scan-settings";

const state = vi.hoisted(() => ({
  administrator: true,
  revoke: vi.fn(),
}));

vi.mock("~/components/workspace-access", () => ({
  useWorkspaceAdministrator: () => state.administrator,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({ scan: { tokens: { invalidate: vi.fn() } } }),
    scan: {
      tokens: {
        useQuery: (_input: unknown, { enabled }: { enabled: boolean }) => ({
          data: enabled
            ? [
                {
                  id: "token-1",
                  label: "Nightly scan",
                  createdAt: new Date(),
                  lastUsedAt: null,
                },
              ]
            : undefined,
        }),
      },
      createToken: {
        useMutation: (options: {
          onSuccess: (created: { token: string }) => void;
        }) => ({
          isPending: false,
          mutate: (
            { label }: { label: string },
            { onSuccess }: { onSuccess: () => void },
          ) => {
            options.onSuccess({ token: `secret for ${label}` });
            onSuccess();
          },
        }),
      },
      revokeToken: {
        useMutation: () => ({ isPending: false, mutate: state.revoke }),
      },
    },
  },
}));

beforeEach(() => {
  state.administrator = true;
  state.revoke.mockReset();
});
afterEach(cleanup);

it("shows a new token once, and revokes one", async () => {
  render(
    <ScanSettings repository={{ id: "repository-1", provider: "gitlab" }} />,
  );
  expect(screen.getByText(/commit=\$CI_COMMIT_SHA/)).toBeInTheDocument();
  await userEvent.type(
    screen.getByRole("textbox", { name: "New upload token" }),
    "Pipeline{Enter}",
  );
  expect(screen.getByDisplayValue("secret for Pipeline")).toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("button", { name: "Revoke Nightly scan" }),
  );
  expect(state.revoke).toHaveBeenCalledWith({
    id: "token-1",
    repositoryId: "repository-1",
  });
});

it("is not shown to members, who cannot create tokens", () => {
  state.administrator = false;
  const { container } = render(
    <ScanSettings repository={{ id: "repository-1", provider: "github" }} />,
  );
  expect(container).toBeEmptyDOMElement();
});
