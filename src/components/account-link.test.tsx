// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { AccountLink, hasSignedInSessionHint } from "./account-link";

afterEach(() => {
  cleanup();
  for (const name of ["__client_uat", "__client_uat_Xy12Ab34"]) {
    // biome-ignore lint/suspicious/noDocumentCookie: tests reset the session hint between cases
    document.cookie = `${name}=; Path=/; Max-Age=0`;
  }
});

describe("hasSignedInSessionHint", () => {
  it("recognizes Clerk's plain and suffixed client cookies", () => {
    expect(hasSignedInSessionHint("__client_uat=1765630000")).toBe(true);
    expect(
      hasSignedInSessionHint("theme=dark; __client_uat_Xy12Ab34=1765630000"),
    ).toBe(true);
  });

  it("treats a signed-out, empty, or missing cookie as signed out", () => {
    expect(hasSignedInSessionHint("__client_uat=0")).toBe(false);
    expect(hasSignedInSessionHint("__client_uat=")).toBe(false);
    expect(hasSignedInSessionHint("reviewduck-theme=dark")).toBe(false);
    expect(hasSignedInSessionHint("")).toBe(false);
  });
});

describe("AccountLink", () => {
  const destinations = {
    signedOut: { href: "/sign-in", label: "Sign in" },
    signedIn: { href: "/dashboard", label: "Open workspace" },
  };

  it("offers sign-in to anonymous visitors without prefetching", () => {
    render(<AccountLink {...destinations} />);

    const link = screen.getByRole("link", { name: "Sign in" });
    expect(link).toHaveAttribute("href", "/sign-in");
    expect(link).toHaveAttribute("rel", "nofollow");
    expect(link).toHaveAttribute("data-session", "signed-out");
  });

  it("offers the workspace to a browser with a signed-in session", () => {
    // biome-ignore lint/suspicious/noDocumentCookie: the test seeds Clerk's session hint
    document.cookie = "__client_uat_Xy12Ab34=1765630000; Path=/";

    render(<AccountLink {...destinations} />);

    const link = screen.getByRole("link", { name: "Open workspace" });
    expect(link).toHaveAttribute("href", "/dashboard");
    expect(link).toHaveAttribute("data-session", "signed-in");
  });
});
