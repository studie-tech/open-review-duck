import { describe, expect, it } from "vitest";
import { htmlAttribute } from "./html-attribute";

describe("htmlAttribute", () => {
  it.each([
    ['<img alt="P1 badge">', "P1 badge"],
    ["<img alt='P1' src=\"a.svg\">", "P1"],
    ["<img ALT = P1>", "P1"],
    ['<img alt="">', ""],
    ['<img title="alt=no" data-alt="other">', undefined],
  ])("reads the alt text of %s", (tag, alt) => {
    expect(htmlAttribute(tag, "alt")).toBe(alt);
  });
});
