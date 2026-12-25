// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { JoinWorkspace } from "./join-workspace";

const accept = vi.hoisted(() => vi.fn());

vi.mock("~/trpc/react", () => ({
  api: {
    team: {
      accept: {
        useMutation: () => ({
          error: null,
          isPending: false,
          isSuccess: false,
          mutate: accept,
        }),
      },
    },
  },
}));

const invitation = {
  alreadyMember: false,
  workspaceId: "workspace-1",
  invitedBy: "Olga",
  members: 3,
  role: "member" as const,
  workspaceName: "Acme",
};

afterEach(cleanup);

it("says who invites to what before joining", async () => {
  render(<JoinWorkspace invitation={invitation} token="opaque" />);
  expect(screen.getByRole("heading")).toHaveTextContent("Join Acme");
  expect(screen.getByText(/Olga invited you as a member/)).toBeVisible();
  expect(accept).not.toHaveBeenCalled();
  await userEvent.click(
    screen.getByRole("button", { name: "Join the workspace" }),
  );
  expect(accept).toHaveBeenCalledWith({ token: "opaque" });
});

it("explains a link that cannot be used", () => {
  render(<JoinWorkspace invitation={null} token="opaque" />);
  expect(screen.getByRole("heading")).toHaveTextContent(
    "This link no longer works",
  );
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});
