import { expect, it } from "vitest";
import { decodeEntities, protectCodeEntities } from "./html-entities";

it("writes out known references once and leaves the rest", () => {
  expect(decodeEntities("a&nbsp;&lt;b&gt; &amp; &quot;c&#39;s&quot;")).toBe(
    `a <b> & "c's"`,
  );
  expect(decodeEntities("&amp;lt; &unknown; AT&T")).toBe("&lt; &unknown; AT&T");
});

it("leaves the references in code as they are written", () => {
  const written = "a &lt; b, `&lt;`, ``&amp;``\n```html\n&nbsp;\n```\n&gt;";
  expect(decodeEntities(protectCodeEntities(written))).toBe(
    "a < b, `&lt;`, ``&amp;``\n```html\n&nbsp;\n```\n>",
  );
});
