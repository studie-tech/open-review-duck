import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { providerTestFailureMessage } from "./provider-test-errors";

/** Builds a Node-style system error with an error code. */
function systemError(message: string, code: string) {
  return Object.assign(new Error(message), { code });
}

describe("providerTestFailureMessage", () => {
  const baseUrl = "http://127.0.0.1:11434/v1";

  it("explains socket and DNS failures with the host", () => {
    expect(
      providerTestFailureMessage(
        systemError("connect ECONNREFUSED ::1:11434", "ECONNREFUSED"),
        baseUrl,
      ),
    ).toBe(
      "Nothing is listening at 127.0.0.1:11434. Check that the model server is running and the base URL is correct.",
    );
    expect(
      providerTestFailureMessage(
        new TypeError("fetch failed", {
          cause: systemError(
            "getaddrinfo ENOTFOUND models.invalid",
            "ENOTFOUND",
          ),
        }),
        "https://models.invalid/v1",
      ),
    ).toBe("The host models.invalid could not be found. Check the base URL.");
  });

  it("explains timeouts and responses that are not a model list", () => {
    expect(
      providerTestFailureMessage(
        new DOMException("The operation was aborted", "AbortError"),
        baseUrl,
      ),
    ).toBe("The provider did not respond within 10 seconds.");
    expect(
      providerTestFailureMessage(
        new SyntaxError(
          `Unexpected token '<', "<!doctype "... is not valid JSON`,
        ),
        baseUrl,
      ),
    ).toContain("did not return an OpenAI-compatible model list");
    const shape = z.object({ data: z.array(z.unknown()) }).safeParse({});
    expect(providerTestFailureMessage(shape.error, baseUrl)).toContain(
      "did not return an OpenAI-compatible model list",
    );
  });

  it("keeps remote-URL policy messages and hides anything else", () => {
    expect(
      providerTestFailureMessage(
        new Error("Private provider hosts are disabled"),
        baseUrl,
      ),
    ).toBe("Private provider hosts are disabled");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(
      providerTestFailureMessage(
        new Error("Failed query: select secret from vault"),
        baseUrl,
      ),
    ).toBe(
      "The provider could not be reached. Check the base URL and credentials, then try again.",
    );
    expect(log).toHaveBeenCalledOnce();
  });
});
