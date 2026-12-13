// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { THEME_COOKIE_NAME } from "~/lib/theme-preference";
import {
  ThemePreferenceScript,
  themePreferenceScript,
} from "./theme-preference-script";

/** Emulates the operating system color-scheme preference. */
function preferDark(dark: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn().mockImplementation(() => ({ matches: dark })),
  });
}

/** Runs the inline script the way the browser does while parsing the head. */
function runScript() {
  new Function(themePreferenceScript)();
}

beforeEach(() => {
  localStorage.clear();
  // biome-ignore lint/suspicious/noDocumentCookie: tests reset the browser preference between cases
  document.cookie = `${THEME_COOKIE_NAME}=; Path=/; Max-Age=0`;
  document.documentElement.className = "";
  document.documentElement.style.colorScheme = "";
  document.head.innerHTML =
    '<link rel="icon" type="image/svg+xml" href="/reviewduck.svg"><link rel="icon" href="/favicon.ico">';
  preferDark(false);
});

describe("ThemePreferenceScript", () => {
  it("renders a parser-blocking inline script that carries the request nonce", () => {
    const script = ThemePreferenceScript({ nonce: "request-nonce" });

    expect(script.type).toBe("script");
    expect(script.props).toMatchObject({
      id: "theme-preference",
      nonce: "request-nonce",
      dangerouslySetInnerHTML: { __html: themePreferenceScript },
    });
    expect(script.props).not.toHaveProperty("src");
    expect(script.props).not.toHaveProperty("strategy");
  });

  it("follows a dark system preference for a first-time visitor", () => {
    preferDark(true);

    runScript();

    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe("dark");
    expect(document.cookie).not.toContain(THEME_COOKIE_NAME);
  });

  it("lets an explicit choice override the system and stores it for the server", () => {
    preferDark(true);
    localStorage.setItem("reviewduck-theme", "light");

    runScript();

    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.cookie).toContain(`${THEME_COOKIE_NAME}=light`);
  });

  it("falls back to the theme cookie when local storage is empty", () => {
    // biome-ignore lint/suspicious/noDocumentCookie: the test seeds the cookie the server already knows
    document.cookie = `${THEME_COOKIE_NAME}=dark; Path=/`;

    runScript();

    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("points only the SVG favicon at the active theme", () => {
    preferDark(true);

    runScript();

    const [svg, ico] = document.head.querySelectorAll("link");
    expect(svg?.getAttribute("href")).toBe("/reviewduck.svg#dark");
    expect(ico?.getAttribute("href")).toBe("/favicon.ico");
  });
});
