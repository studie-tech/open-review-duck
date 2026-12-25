// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DigestSettings } from "./digest-settings";

type Props = ComponentProps<typeof DigestSettings>;

const calls = vi.hoisted(() => ({
  remove: vi.fn(),
  save: vi.fn(),
  sendNow: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
}));
vi.mock("~/trpc/react", () => {
  /** Answers a mutation the way the server would. */
  const mutation =
    (call: (input: unknown) => unknown) =>
    (options: { onSuccess: (result: unknown, input: unknown) => void }) => ({
      error: null,
      isPending: false,
      mutate: (input: unknown) => options.onSuccess(call(input), input),
      reset: vi.fn(),
    });
  return {
    api: {
      digest: {
        remove: { useMutation: mutation(calls.remove) },
        save: { useMutation: mutation(calls.save) },
        sendNow: { useMutation: mutation(calls.sendNow) },
      },
    },
  };
});

const digest: NonNullable<Props["initialDigest"]> = {
  enabled: true,
  hour: 9,
  lastError: null,
  lastSentAt: null,
  timeZone: "Europe/Copenhagen",
  webhookHost: "hooks.chat.example",
};

/** Renders the settings of a reviewer with one waiting pull request. */
function renderSettings(initialDigest: Props["initialDigest"]) {
  render(
    <DigestSettings
      initialDigest={initialDigest}
      initialPreview={{
        listed: [
          {
            id: "one",
            title: "Round tax",
            reference: "acme/web #12",
            details: "Review requested · waiting 3 days",
          },
        ],
        waiting: 1,
        ready: 2,
      }}
      localMode={false}
    />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.save.mockImplementation(
    (input: { hour: number; enabled: boolean }) => ({
      ...digest,
      enabled: input.enabled,
      hour: input.hour,
    }),
  );
  calls.sendNow.mockReturnValue({ sent: true });
});
afterEach(cleanup);

it("connects a webhook at the chosen hour", async () => {
  const user = userEvent.setup();
  renderSettings(null);
  expect(screen.getByText("1 pull request waits for you")).toBeVisible();
  expect(screen.getByText("2 ready to start")).toBeVisible();
  const connect = screen.getByRole("button", { name: "Connect" });
  expect(connect).toBeDisabled();

  await user.type(
    screen.getByLabelText("Webhook address"),
    "https://hooks.chat.example/abc",
  );
  await user.selectOptions(screen.getByLabelText("Weekdays at"), "07:00");
  await user.click(connect);

  expect(calls.save).toHaveBeenCalledWith({
    enabled: true,
    hour: 7,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    webhookUrl: "https://hooks.chat.example/abc",
  });
  expect(screen.getByText(/Posting to hooks\.chat\.example/u)).toBeVisible();
});

it("pauses, sends, and removes a connected digest", async () => {
  const user = userEvent.setup();
  renderSettings(digest);
  await user.click(
    screen.getByRole("checkbox", { name: "Send the daily digest" }),
  );
  expect(calls.save).toHaveBeenCalledWith({
    enabled: false,
    hour: 9,
    timeZone: "Europe/Copenhagen",
  });
  await user.click(screen.getByRole("button", { name: "Send now" }));
  expect(calls.sendNow).toHaveBeenCalledOnce();
  await user.click(screen.getByRole("button", { name: "Remove" }));
  expect(calls.remove).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "Connect" })).toBeVisible();
});

it("shows why the last digest did not arrive", () => {
  renderSettings({
    ...digest,
    lastError: "The webhook answered with status 410.",
  });
  expect(screen.getByRole("status")).toHaveTextContent(
    "The last digest was not delivered. The webhook answered with status 410.",
  );
});
