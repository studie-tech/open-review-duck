import { describe, expect, it } from "vitest";
import { inboxViewHref, parseInboxView } from "./inbox-view";

describe("inbox view URLs", () => {
  it("reads known views and ignores anything else", () => {
    expect(parseInboxView("reviewed")).toBe("reviewed");
    expect(parseInboxView("continue")).toBe("continue");
    expect(parseInboxView("everything")).toBe("all");
    expect(parseInboxView(null)).toBe("all");
  });

  it("links the default view without a parameter", () => {
    expect(inboxViewHref("all")).toBe("/pullrequests");
    expect(inboxViewHref("removed")).toBe("/pullrequests?view=removed");
  });
});
