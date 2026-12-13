// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  searchWithParams,
  useSearchParamsHistory,
  writeSearchParams,
} from "./search-param-state";

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("searchWithParams", () => {
  it("sets, replaces, and removes parameters while keeping the rest", () => {
    expect(searchWithParams("?monitor=a&tab=b", { section: "rules" })).toBe(
      "?monitor=a&tab=b&section=rules",
    );
    expect(searchWithParams("?monitor=a", { monitor: "b" })).toBe("?monitor=b");
    expect(searchWithParams("?view=closed", { view: undefined })).toBe("");
  });
});

describe("writeSearchParams", () => {
  it("pushes a new entry only when the address changes", () => {
    window.history.replaceState(null, "", "/pullrequests#top");
    const push = vi.spyOn(window.history, "pushState");

    writeSearchParams({ view: "reviewed" });
    writeSearchParams({ view: "reviewed" });

    expect(push).toHaveBeenCalledTimes(1);
    expect(window.location.pathname + window.location.search).toBe(
      "/pullrequests?view=reviewed",
    );
    expect(window.location.hash).toBe("#top");
    push.mockRestore();
  });

  it("can replace the current entry instead", () => {
    window.history.replaceState(null, "", "/repo-reviews");
    const length = window.history.length;

    writeSearchParams({ monitor: "m-1" }, "replace");

    expect(window.location.search).toBe("?monitor=m-1");
    expect(window.history.length).toBe(length);
  });
});

describe("useSearchParamsHistory", () => {
  it("reports the restored parameters after Back or Forward", () => {
    const onChange = vi.fn();
    const { unmount } = renderHook(() => useSearchParamsHistory(onChange));
    window.history.replaceState(null, "", "/pullrequests?view=closed");

    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0].get("view")).toBe("closed");
    unmount();
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
