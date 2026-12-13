import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(
  new URL("./globals.css", import.meta.url),
  "utf8",
);

/** Reads the hex custom properties declared directly inside one selector block. */
function themeTokens(selector: string) {
  const start = stylesheet.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`Missing ${selector} block`);
  const block = stylesheet.slice(start, stylesheet.indexOf("}", start));
  const tokens = new Map(
    [...block.matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6});/gi)].map(
      ([, name = "", value = ""]) => [name, value],
    ),
  );
  return {
    names: [...tokens.keys()],
    /** Returns a declared token, failing loudly when the theme omits it. */
    get(name: string) {
      const value = tokens.get(name);
      if (!value) throw new Error(`${selector} does not declare ${name}`);
      return value;
    },
  };
}

/** Splits a hex colour into sRGB channels between 0 and 1. */
function channels(hex: string): [number, number, number] {
  return [1, 3, 5].map(
    (offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255,
  ) as [number, number, number];
}

/** Converts an sRGB hex colour to its WCAG relative luminance. */
function luminance(hex: string) {
  const [red, green, blue] = channels(hex).map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  ) as [number, number, number];
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** Returns the WCAG contrast ratio between two hex colours. */
function contrast(first: string, second: string) {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Returns the HSL hue of a hex colour in degrees. */
function hue(hex: string) {
  const [red, green, blue] = channels(hex);
  const max = Math.max(red, green, blue);
  const range = max - Math.min(red, green, blue);
  if (range === 0) return 0;
  const sector =
    max === red
      ? ((green - blue) / range + 6) % 6
      : max === green
        ? (blue - red) / range + 2
        : (red - green) / range + 4;
  return sector * 60;
}

const SURFACES = [
  "--app-canvas",
  "--app-panel",
  "--app-surface",
  "--app-surface-subtle",
  "--app-code",
];
const TEXT_TOKENS = [
  "--app-text",
  "--app-text-muted",
  "--app-text-subtle",
  "--app-accent",
  "--app-cyan",
  "--app-coral",
  "--app-ai",
  "--app-addition",
  "--app-success",
];

describe.each([
  ["light", ":root"],
  ["dark", ":root.dark"],
])("%s theme tokens", (_theme, selector) => {
  const tokens = themeTokens(selector);

  it.each(
    TEXT_TOKENS.flatMap((text) => SURFACES.map((surface) => [text, surface])),
  )("keeps %s readable as small text on %s", (text = "", surface = "") => {
    expect(
      contrast(tokens.get(text), tokens.get(surface)),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it.each(tokens.names.filter((name) => name.startsWith("--syntax-")))(
    "keeps %s readable on code backgrounds",
    (token) => {
      expect(
        contrast(tokens.get(token), tokens.get("--app-code")),
      ).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each(["--app-accent", "--app-accent-hover"])(
    "keeps labels readable on %s fills",
    (fill) => {
      expect(
        contrast(tokens.get("--app-accent-foreground"), tokens.get(fill)),
      ).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each(["--app-coral", "--app-accent"])(
    "gives success a hue clearly apart from %s",
    (token) => {
      const distance = Math.abs(
        hue(tokens.get("--app-success")) - hue(tokens.get(token)),
      );
      expect(Math.min(distance, 360 - distance)).toBeGreaterThanOrEqual(90);
    },
  );
});
