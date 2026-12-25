// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { AgentSettings } from "./agent-settings";

const revoke = vi.hoisted(() => vi.fn());

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({ agent: { tokens: { invalidate: vi.fn() } } }),
    agent: {
      tokens: {
        useQuery: (_input: unknown, options: { initialData: unknown }) => ({
          data: options.initialData,
        }),
      },
      createToken: {
        useMutation: (options: {
          onSuccess: (created: { id: string; token: string }) => void;
        }) => ({
          isPending: false,
          mutate: (
            _input: unknown,
            { onSuccess }: { onSuccess: () => void },
          ) => {
            options.onSuccess({ id: "token-2", token: "reviewduck_new" });
            onSuccess();
          },
        }),
      },
      revokeToken: {
        useMutation: (options: {
          onSuccess: (revoked: undefined, input: { id: string }) => void;
        }) => ({
          isPending: false,
          mutate: (input: { id: string }) => {
            revoke(input);
            options.onSuccess(undefined, input);
          },
        }),
      },
    },
  },
}));

afterEach(cleanup);

it("keeps a new token in the instructions until it is revoked", async () => {
  render(
    <AgentSettings
      address="https://review.example/api/mcp"
      initialTokens={[
        {
          id: "token-1",
          label: "Old laptop",
          createdAt: new Date("2026-12-01T12:00:00Z"),
          lastUsedAt: null,
        },
        {
          id: "token-2",
          label: "Work laptop",
          createdAt: new Date("2026-12-02T12:00:00Z"),
          lastUsedAt: null,
        },
      ]}
    />,
  );
  expect(screen.getAllByText(/Bearer YOUR_TOKEN/)).toHaveLength(2);
  const name = screen.getByRole("textbox", { name: "New access token" });
  await userEvent.type(name, "Work laptop{Enter}");
  expect(name).toHaveValue("");
  expect(screen.getByDisplayValue("reviewduck_new")).toBeInTheDocument();
  expect(screen.getAllByText(/Bearer reviewduck_new/)).toHaveLength(2);
  await userEvent.click(
    screen.getByRole("button", { name: "Revoke Old laptop" }),
  );
  expect(revoke).toHaveBeenCalledWith({ id: "token-1" });
  expect(screen.getAllByText(/Bearer reviewduck_new/)).toHaveLength(2);
  await userEvent.click(
    screen.getByRole("button", { name: "Revoke Work laptop" }),
  );
  expect(screen.getAllByText(/Bearer YOUR_TOKEN/)).toHaveLength(2);
});
