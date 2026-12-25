// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  DismissedDeepReviewFindings,
  FindingDismissalForm,
} from "./finding-dismissal";

vi.mock("~/trpc/react", () => ({ api: {} }));

afterEach(cleanup);

it("dismisses with the reason that was chosen", async () => {
  const onDismiss = vi.fn();
  render(
    <FindingDismissalForm
      pending={false}
      onCancel={vi.fn()}
      onDismiss={onDismiss}
    />,
  );
  await userEvent.keyboard("The proxy checks this.");
  await userEvent.click(screen.getByRole("button", { name: "Intended" }));
  expect(onDismiss).toHaveBeenCalledWith("intended", "The proxy checks this.");
});

it("closes on Escape without closing what is around it", async () => {
  const onCancel = vi.fn();
  const onOuterKey = vi.fn();
  render(
    // biome-ignore lint/a11y/noStaticElementInteractions: stands in for the finding card.
    <div onKeyDown={onOuterKey}>
      <FindingDismissalForm
        pending={false}
        onCancel={onCancel}
        onDismiss={vi.fn()}
      />
    </div>,
  );
  await userEvent.keyboard("{Escape}");
  expect(onCancel).toHaveBeenCalledOnce();
  expect(onOuterKey).not.toHaveBeenCalled();
});

it("offers to restore each dismissed finding", async () => {
  const onRestore = vi.fn();
  render(
    <DismissedDeepReviewFindings
      findings={[
        {
          id: "finding-1",
          dismissal: "minor",
          path: "src/a.ts",
          severity: "low",
          title: "Vague name",
        },
      ]}
      onRestore={onRestore}
      restoring={false}
    />,
  );
  expect(screen.getByText(/Not worth it/)).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Restore Vague name" }),
  );
  expect(onRestore).toHaveBeenCalledWith("finding-1");
});
