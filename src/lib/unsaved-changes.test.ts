// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { inAppNavigationTarget } from "./unsaved-changes";

const current = { href: "http://localhost/settings/ai" };

/** Renders one anchor and returns a primary click on its child text. */
function clickOn(
  attributes: Record<string, string>,
  modifiers: Partial<
    Record<"metaKey" | "ctrlKey" | "shiftKey" | "altKey", boolean>
  > = {},
) {
  const anchor = document.createElement("a");
  for (const [name, value] of Object.entries(attributes)) {
    anchor.setAttribute(name, value);
  }
  const label = document.createElement("span");
  label.textContent = "Go";
  anchor.append(label);
  document.body.append(anchor);
  return {
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...modifiers,
    target: label,
  };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("inAppNavigationTarget", () => {
  it("returns the destination of a plain in-app link", () => {
    expect(
      inAppNavigationTarget(clickOn({ href: "/dashboard?tab=open" }), current),
    ).toBe("/dashboard?tab=open");
  });

  it("ignores clicks that do not leave the page in this tab", () => {
    expect(
      inAppNavigationTarget(
        clickOn({ href: "/dashboard" }, { metaKey: true }),
        current,
      ),
    ).toBeNull();
    expect(
      inAppNavigationTarget(
        clickOn({ href: "/dashboard", target: "_blank" }),
        current,
      ),
    ).toBeNull();
    expect(
      inAppNavigationTarget(
        clickOn({ href: "/export", download: "" }),
        current,
      ),
    ).toBeNull();
    expect(
      inAppNavigationTarget(clickOn({ href: "#plans" }), current),
    ).toBeNull();
    expect(
      inAppNavigationTarget(
        clickOn({ href: "https://docs.example.com/" }),
        current,
      ),
    ).toBeNull();
  });

  it("ignores clicks outside links", () => {
    const button = document.createElement("button");
    document.body.append(button);
    expect(
      inAppNavigationTarget(
        {
          defaultPrevented: false,
          button: 0,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          target: button,
        },
        current,
      ),
    ).toBeNull();
  });
});
