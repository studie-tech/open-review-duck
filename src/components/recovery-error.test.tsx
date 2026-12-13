// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RecoveryError } from "./recovery-error";

afterEach(cleanup);

describe("RecoveryError", () => {
  it("re-fetches the failed segment when the reader tries again", async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(
      <RecoveryError
        backHref="/dashboard"
        backLabel="Back to dashboard"
        description="The data connection may still be waking up."
        error={new Error("connect ECONNREFUSED")}
        eyebrow="Page temporarily unavailable"
        logLabel="Workspace page failed to load"
        retry={retry}
        title="We couldn’t load this page."
      />,
    );

    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(retry).toHaveBeenCalledOnce();
    expect(
      screen.getByRole("link", { name: "Back to dashboard" }),
    ).toHaveAttribute("href", "/dashboard");
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
  });
});
