import { describe, expect, it } from "vitest";
import { isHttpUrl } from "./http-url";

describe("isHttpUrl", () => {
  it("accepts absolute HTTP and HTTPS URLs only", () => {
    expect(isHttpUrl("https://github.example.com/api/v3")).toBe(true);
    expect(isHttpUrl("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isHttpUrl("github.example.com/api/v3")).toBe(false);
    expect(isHttpUrl("not a url")).toBe(false);
    expect(isHttpUrl("ftp://files.example.com")).toBe(false);
  });
});
