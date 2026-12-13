import { describe, expect, it } from "vitest";
import { parseProviderBaseUrl } from "./provider-base-url";

describe("parseProviderBaseUrl", () => {
  it.each([
    [undefined, undefined],
    ["", undefined],
    ["   ", undefined],
    ["https://github.example.com/api/v3", "https://github.example.com/api/v3"],
    ["https://github.example.com/api/v3/", "https://github.example.com/api/v3"],
    [
      "  HTTPS://GitHub.Example.com:443/api/v3//  ",
      "https://github.example.com/api/v3",
    ],
    ["http://127.0.0.1:4790/api/v3/", "http://127.0.0.1:4790/api/v3"],
    ["http://gitlab.internal:80/", "http://gitlab.internal"],
    ["https://dev.azure.com/acme/", "https://dev.azure.com/acme"],
  ])("reads %j as %j", (input, expected) => {
    expect(parseProviderBaseUrl(input)).toEqual({ ok: true, url: expected });
  });

  it.each([
    ["github.example.com/api/v3", "full URL"],
    ["ftp://github.example.com/api/v3", "https://"],
    ["https://user:secret@github.example.com/api/v3", "user name"],
    ["https://github.example.com/api/v3?per_page=1", "query string"],
    ["https://github.example.com/api/v3#top", "fragment"],
  ])("explains why %s is refused", (input, reason) => {
    const result = parseProviderBaseUrl(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain(reason);
  });
});
