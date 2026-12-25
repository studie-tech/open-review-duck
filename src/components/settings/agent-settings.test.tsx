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
          onSuccess: (created: { token: string }) => void;
        }) => ({
          isPending: false,
          mutate: (
            _input: unknown,
            { onSuccess }: { onSuccess: () => void },
          ) => {
            options.onSuccess({ token: "reviewduck_new" });
            onSuccess();
          },
        }),
      },
      revokeToken: {
        useMutation: () => ({ isPending: false, mutate: revoke }),
      },
    },
  },
}));

afterEach(cleanup);

it("puts a new token into the instructions", async () => {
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
});
