import { describe, expect, it } from "vitest";
import { z } from "zod";
import { trpcCodeMessage, userFacingErrorMessage } from "./user-facing-error";

describe("userFacingErrorMessage", () => {
  it("passes readable messages through", () => {
    expect(userFacingErrorMessage(new Error("Token was rejected"))).toBe(
      "Token was rejected",
    );
    expect(userFacingErrorMessage("Provider returned HTTP 401")).toBe(
      "Provider returned HTTP 401",
    );
  });

  it("describes serialized validation issues", () => {
    const parsed = z
      .object({ name: z.string().trim().min(1) })
      .safeParse({ name: "   " });
    expect(userFacingErrorMessage(parsed.error)).toBe("Name is required.");
  });

  it("explains bare error codes, transport failures and unparseable responses", () => {
    expect(userFacingErrorMessage(new Error("NOT_FOUND"))).toBe(
      "This item no longer exists, or you do not have access to it.",
    );
    expect(userFacingErrorMessage(new TypeError("Failed to fetch"))).toBe(
      "ReviewDuck could not be reached. Check your connection and try again.",
    );
    expect(
      userFacingErrorMessage(
        new SyntaxError(
          `Unexpected token '<', "<!doctype "... is not valid JSON`,
        ),
      ),
    ).toBe("ReviewDuck returned an unexpected response. Please try again.");
  });

  it("uses the fallback when there is nothing to show", () => {
    expect(userFacingErrorMessage(undefined)).toBe(
      "Something went wrong. Please try again.",
    );
    expect(userFacingErrorMessage(new Error(""), "Could not save")).toBe(
      "Could not save",
    );
  });
});

describe("trpcCodeMessage", () => {
  it("only recognizes tRPC error codes", () => {
    expect(trpcCodeMessage("FORBIDDEN")).toBe(
      "You do not have permission to do that.",
    );
    expect(trpcCodeMessage("toString")).toBeUndefined();
    expect(trpcCodeMessage("Token was rejected")).toBeUndefined();
  });
});
