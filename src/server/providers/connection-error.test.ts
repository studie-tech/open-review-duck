import { describe, expect, it } from "vitest";
import { RemoteUrlError } from "~/server/security/remote-url";
import { providerConnectionErrorMessage } from "./connection-error";
import { ProviderError } from "./types";

describe("providerConnectionErrorMessage", () => {
  it("explains rejected GitHub tokens", () => {
    expect(
      providerConnectionErrorMessage(
        "github",
        new ProviderError("github", "401 Unauthorized", 401),
      ),
    ).toBe(
      "GitHub rejected this token. Create a new token, copy the complete value, and try again.",
    );
  });

  it("names the missing GitHub permissions when access is blocked", () => {
    expect(
      providerConnectionErrorMessage(
        "github",
        new ProviderError("github", "403 Forbidden", 403),
      ),
    ).toContain(
      "Contents: Read and write, Pull requests: Read and write, and Commit statuses: Read-only",
    );
  });

  it("distinguishes rate limits from missing permissions", () => {
    expect(
      providerConnectionErrorMessage(
        "gitlab",
        new ProviderError("gitlab", "403 API rate limit exceeded", 403),
      ),
    ).toBe(
      "GitLab's API rate limit is exhausted. Wait for GitLab to reset it before retrying; repeated retries will not help.",
    );
  });

  it("names a repository GitHub no longer returns", () => {
    expect(
      providerConnectionErrorMessage(
        "github",
        new ProviderError("github", "404 Not Found", 404),
        { repository: { owner: "MathiasGruber", name: "apotek-software" } },
      ),
    ).toBe(
      "GitHub could not find MathiasGruber/apotek-software. It may have been renamed, transferred or deleted, removed from the GitHub App installation's selected repositories, or the token can no longer see it.",
    );
  });

  it("names a repository Azure DevOps no longer returns", () => {
    expect(
      providerConnectionErrorMessage(
        "azure_devops",
        new ProviderError("azure_devops", "404 Not Found", 404),
        { repository: { owner: "DSAIE", name: "hub-app" } },
      ),
    ).toBe(
      "Azure DevOps could not find DSAIE/hub-app. It may have been renamed, transferred or deleted, or the token can no longer see it.",
    );
  });

  it("explains GitHub Enterprise URL failures", () => {
    expect(
      providerConnectionErrorMessage(
        "github",
        new ProviderError("github", "404 Not Found", 404),
      ),
    ).toContain("leave it empty for github.com");
  });

  it("explains credentials that cannot be used by this deployment", () => {
    expect(
      providerConnectionErrorMessage(
        "azure_devops",
        new Error("Azure DevOps connections require a personal access token"),
      ),
    ).toBe(
      "Azure DevOps cannot use the saved token in this deployment. Replace the token to store a compatible credential here.",
    );
  });

  it("explains inactive provider authorization", () => {
    expect(
      providerConnectionErrorMessage(
        "gitlab",
        new Error(
          "Provider authorization is revoked; reconnect it before continuing",
        ),
      ),
    ).toBe(
      "GitLab authorization is no longer active. Reconnect the account before retrying.",
    );
  });

  it("explains unavailable encrypted credentials", () => {
    expect(
      providerConnectionErrorMessage(
        "github",
        new Error("Provider encrypted token could not be decrypted"),
      ),
    ).toBe(
      "GitHub's saved token is unavailable or could not be decrypted. Replace the token to restore access.",
    );
  });

  it("names a provider host that does not resolve", () => {
    expect(
      providerConnectionErrorMessage(
        "github",
        new RemoteUrlError("unresolved", "Remote host did not resolve", {
          hostname: "github.example.invalid",
        }),
      ),
    ).toBe(
      "github.example.invalid could not be found. Check the host name in the GitHub URL.",
    );
  });

  it("points a local installation at the private-host setting", () => {
    expect(
      providerConnectionErrorMessage(
        "gitlab",
        new RemoteUrlError("private", "Private provider hosts are disabled", {
          hostname: "gitlab.internal",
        }),
      ),
    ).toContain("ALLOW_PRIVATE_PROVIDER_HOSTS=true");
  });

  it("explains an unsupported URL scheme", () => {
    expect(
      providerConnectionErrorMessage(
        "azure_devops",
        new RemoteUrlError("scheme", "Provider URLs must use HTTP or HTTPS"),
      ),
    ).toBe(
      "The Azure DevOps URL must start with https:// (or http:// on your network).",
    );
  });

  it("reports a socket aborted by its timeout as a timeout", () => {
    const aborted = new Error("The operation was aborted", {
      cause: new DOMException("The operation timed out.", "TimeoutError"),
    });
    aborted.name = "AbortError";
    expect(providerConnectionErrorMessage("github", aborted)).toBe(
      "GitHub did not respond in time. Check the provider URL and try again.",
    );
  });
});
