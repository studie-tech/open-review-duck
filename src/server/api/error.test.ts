import { TRPCError } from "@trpc/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { internalErrorDetails, publicTrpcErrorMessage } from "./error";

describe("tRPC error safety", () => {
  it("replaces unexpected implementation details with stable public copy", () => {
    expect(
      publicTrpcErrorMessage(
        new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            "Failed query: insert into provider_connection params: private",
        }),
      ),
    ).toBe("ReviewDuck could not complete this request. Please try again.");
    expect(
      publicTrpcErrorMessage(
        new TRPCError({ code: "BAD_REQUEST", message: "Token was rejected" }),
      ),
    ).toBe("Token was rejected");
  });

  it("describes input validation failures instead of serializing them", () => {
    const parsed = z
      .object({ accessToken: z.string().trim().min(1), baseUrl: z.url() })
      .safeParse({ accessToken: "   ", baseUrl: "github.example.com/api/v3" });
    if (parsed.success) throw new Error("Expected the input to be rejected");
    const message = publicTrpcErrorMessage(
      new TRPCError({ code: "BAD_REQUEST", cause: parsed.error }),
    );

    expect(message).toBe(
      "Access token is required. 1 other field also needs attention.",
    );
    expect(message).not.toContain("[");
  });

  it("gives errors thrown without a message readable copy for their code", () => {
    expect(publicTrpcErrorMessage(new TRPCError({ code: "NOT_FOUND" }))).toBe(
      "This item no longer exists, or you do not have access to it.",
    );
  });

  it("keeps structural database diagnostics without the failed query", () => {
    const databaseError = Object.assign(new Error("private database detail"), {
      code: "23502",
      table: "open_review_duck_provider_connection",
      column: "encryptedAccessToken",
    });
    const queryError = new Error(
      "Failed query: insert into provider_connection params: private",
      { cause: databaseError },
    );

    expect(internalErrorDetails(queryError)).toEqual({
      name: "Error",
      code: "23502",
      constraint: undefined,
      table: "open_review_duck_provider_connection",
      column: "encryptedAccessToken",
    });
  });
});
