// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewUnitUsages } from "./review-unit-usages";

const source = vi.fn();
const usages = vi.fn();

vi.mock("~/trpc/react", () => ({
  api: {
    review: {
      usageSource: { useQuery: () => ({ data: source() }) },
      unitUsages: {
        useQuery: (_input: unknown, options: { enabled: boolean }) =>
          options.enabled ? usages() : { isFetching: false },
      },
    },
  },
}));

const unit = {
  changeType: "modified",
  id: "unit",
  kind: "function",
  name: "total",
  path: "src/price.ts",
};
const usage = {
  caller: "pay",
  certain: true,
  isTest: false,
  line: 3,
  path: "src/checkout.ts",
  text: "return total();",
  url: "https://github.com/acme/shop/blob/abc/src/checkout.ts#L3",
};

/** Renders the section with the given changes to its usual props. */
function show(props: Partial<ComponentProps<typeof ReviewUnitUsages>> = {}) {
  return render(
    <ReviewUnitUsages
      dependents={[]}
      onOpenUnit={vi.fn()}
      pullRequestId="pull"
      snapshotId="snapshot"
      unit={unit}
      {...props}
    />,
  );
}

beforeEach(() => {
  source.mockReturnValue("search");
  usages.mockReturnValue({
    data: { kind: "found", complete: true, usages: [usage] },
    isFetching: false,
  });
});
afterEach(cleanup);

describe("where a unit is used", () => {
  it("searches the provider only when asked", () => {
    show();
    expect(usages).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: /outside this pull request/ }),
    );
    expect(screen.getByText("1 place outside this pull request")).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Open src/checkout.ts at line 3" })
        .getAttribute("href"),
    ).toBe(usage.url);
    expect(screen.getByText("in pay")).toBeTruthy();
    expect(screen.getByText("No test names it")).toBeTruthy();
  });

  it("answers at once from a semantic index", () => {
    source.mockReturnValue("index");
    show();
    expect(screen.getByText("1 place outside this pull request")).toBeTruthy();
  });

  it("opens a changed unit that relies on it", () => {
    const onOpenUnit = vi.fn();
    source.mockReturnValue("index");
    show({
      dependents: [
        { id: "test", kind: "test", name: "adds", path: "src/price.test.ts" },
      ],
      onOpenUnit,
    });
    expect(screen.getByText("1 changed unit relies on it")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /adds/ }));
    expect(onOpenUnit).toHaveBeenCalledWith("test");
    expect(screen.queryByText("No test names it")).toBeNull();
  });

  it("warns about code that uses what the change removes", () => {
    source.mockReturnValue("index");
    show({ unit: { ...unit, changeType: "deleted" } });
    expect(
      screen.getByText(/removes it, but 1 place still uses it/),
    ).toBeTruthy();
  });

  it("tells apart uses it is not sure of, and results left out", () => {
    source.mockReturnValue("index");
    usages.mockReturnValue({
      data: {
        kind: "found",
        complete: false,
        usages: [{ ...usage, certain: false }],
      },
      isFetching: false,
    });
    show();
    expect(screen.getByText("same name")).toBeTruthy();
    expect(screen.getByText(/did not cover every file/)).toBeTruthy();
  });

  it("claims no more than the files it checked", () => {
    source.mockReturnValue("index");
    usages.mockReturnValue({
      data: { kind: "found", complete: false, usages: [] },
      isFetching: false,
    });
    show();
    expect(
      screen.getByText("No use outside this pull request in the files checked"),
    ).toBeTruthy();
    expect(
      screen.getByText("No test in the files checked names it"),
    ).toBeTruthy();
  });

  it("offers another try when the provider is busy", () => {
    const refetch = vi.fn();
    source.mockReturnValue("index");
    usages.mockReturnValue({
      data: { kind: "unavailable", reason: "rate_limited" },
      isFetching: false,
      refetch,
    });
    show();
    expect(screen.getByText(/few code searches a minute/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch).toHaveBeenCalled();
  });

  it("stays away when nothing can answer, or the unit has no name", () => {
    source.mockReturnValue("none");
    expect(show().container.innerHTML).toBe("");
    source.mockReturnValue("index");
    expect(show({ unit: { ...unit, kind: "test" } }).container.innerHTML).toBe(
      "",
    );
  });
});
