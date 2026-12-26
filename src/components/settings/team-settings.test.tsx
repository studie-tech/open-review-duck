// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamSettings } from "./team-settings";

type Team = ComponentProps<typeof TeamSettings>["initialTeam"];

const calls = vi.hoisted(() => ({
  changeRole: vi.fn(),
  invalidate: vi.fn(),
  invite: vi.fn(),
  remove: vi.fn(),
  rename: vi.fn(),
  revokeInvitation: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("~/trpc/react", () => {
  /** Answers a mutation the way the server would. */
  const mutation = (call: (input: unknown) => unknown) => ({
    useMutation: (options: {
      onSuccess: (result: unknown, input: unknown) => void;
    }) => ({
      isPending: false,
      mutate: (input: unknown) => options.onSuccess(call(input), input),
    }),
  });
  return {
    api: {
      useUtils: () => ({
        team: { current: { invalidate: calls.invalidate } },
      }),
      team: {
        changeRole: mutation(calls.changeRole),
        current: {
          useQuery: (_input: unknown, options: { initialData: unknown }) => ({
            data: options.initialData,
          }),
        },
        invite: mutation(calls.invite),
        remove: mutation(calls.remove),
        rename: mutation(calls.rename),
        revokeInvitation: mutation(calls.revokeInvitation),
      },
    },
  };
});

const team: Team = {
  administrator: true,
  invitations: [
    {
      id: "invitation-1",
      role: "admin",
      createdAt: new Date("2026-09-01T10:00:00Z"),
      expiresAt: new Date("2026-09-08T10:00:00Z"),
    },
  ],
  members: [
    {
      userId: "olga",
      displayName: "Olga",
      email: "olga@acme.example",
      imageUrl: null,
      role: "owner",
      joinedAt: new Date("2026-09-01T10:00:00Z"),
    },
    {
      userId: "tariq",
      displayName: null,
      email: "tariq@acme.example",
      imageUrl: null,
      role: "member",
      joinedAt: new Date("2026-09-02T10:00:00Z"),
    },
  ],
  name: "Acme",
  viewerId: "olga",
  workspaceId: "workspace-1",
};

beforeEach(() => {
  vi.clearAllMocks();
  calls.invite.mockReturnValue({ token: "opaque-token" });
});

afterEach(cleanup);

it("shows a new invitation link once", async () => {
  render(<TeamSettings initialTeam={team} />);
  await userEvent.click(screen.getByRole("radio", { name: /Admin/ }));
  await userEvent.click(screen.getByRole("button", { name: "Create a link" }));
  expect(calls.invite).toHaveBeenCalledWith({ role: "admin" });
  expect(screen.getByLabelText("Invitation link")).toHaveValue(
    `${window.location.origin}/join/opaque-token`,
  );

  await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
  expect(calls.revokeInvitation).toHaveBeenCalledWith({
    invitationId: "invitation-1",
  });
  expect(screen.queryByLabelText("Invitation link")).not.toBeInTheDocument();
});

it("changes a role and confirms before removing someone", async () => {
  render(<TeamSettings initialTeam={team} />);
  await userEvent.selectOptions(
    screen.getByLabelText("Role of tariq@acme.example"),
    "admin",
  );
  expect(calls.changeRole).toHaveBeenCalledWith({
    userId: "tariq",
    role: "admin",
  });

  await userEvent.click(
    screen.getByRole("button", { name: "Remove tariq@acme.example" }),
  );
  expect(calls.remove).not.toHaveBeenCalled();
  await userEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: /Remove/ }),
  );
  expect(calls.remove).toHaveBeenCalledWith({ userId: "tariq" });
});

it("offers the owner no way to leave", () => {
  render(<TeamSettings initialTeam={team} />);
  expect(
    screen.queryByRole("button", { name: "Leave the workspace" }),
  ).not.toBeInTheDocument();
});

it("lets a member look and leave, and nothing else", () => {
  render(
    <TeamSettings
      initialTeam={{
        ...team,
        administrator: false,
        invitations: [],
        viewerId: "tariq",
      }}
    />,
  );
  expect(
    screen.getAllByRole("button").map((button) => button.ariaLabel),
  ).toEqual(["About Team", "Leave the workspace"]);
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
});
