// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { isolateOverlay } from "./overlay-isolation";

afterEach(() => {
  document.body.innerHTML = "";
});

/** Builds a shell with navigation, an overlay route and page chrome. */
function renderShell() {
  document.body.innerHTML = `
    <div id="shell">
      <aside id="sidebar"><a href="/">Home</a></aside>
      <div id="column">
        <header id="header"><button>Theme</button></header>
        <div id="overlay"><button>Back</button></div>
        <footer id="footer"></footer>
      </div>
    </div>
    <section id="toasts" aria-live="polite"></section>
    <next-route-announcer id="announcer"></next-route-announcer>
    <script id="script"></script>
    <div id="already-inert" inert></div>
  `;
  return document.getElementById("overlay") as HTMLElement;
}

/** Reports whether the element with this id is marked inert. */
const inert = (id: string) =>
  document.getElementById(id)?.hasAttribute("inert");

describe("isolateOverlay", () => {
  it("makes the page behind the overlay inert", () => {
    isolateOverlay(renderShell());

    expect(inert("sidebar")).toBe(true);
    expect(inert("header")).toBe(true);
    expect(inert("footer")).toBe(true);
    expect(inert("overlay")).toBe(false);
    expect(inert("column")).toBe(false);
    expect(inert("shell")).toBe(false);
  });

  it("leaves live regions, custom elements and scripts alone", () => {
    isolateOverlay(renderShell());

    expect(inert("toasts")).toBe(false);
    expect(inert("announcer")).toBe(false);
    expect(inert("script")).toBe(false);
  });

  it("releases only what it marked", () => {
    const release = isolateOverlay(renderShell());
    release();

    expect(inert("sidebar")).toBe(false);
    expect(inert("header")).toBe(false);
    expect(inert("already-inert")).toBe(true);
  });
});
