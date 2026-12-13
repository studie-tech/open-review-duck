import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  describeValidationIssue,
  describeValidationIssues,
  fieldLabel,
  parseSerializedValidationIssues,
  validationProblem,
} from "./validation-messages";

/** Returns the issues Zod reports for one rejected value. */
function issuesFor(schema: z.ZodType, value: unknown) {
  const result = schema.safeParse(value);
  if (result.success) throw new Error("Expected the value to be rejected");
  return result.error.issues;
}

/** Describes the first issue Zod reports for one rejected value. */
function describe1(schema: z.ZodType, value: unknown) {
  const [issue] = issuesFor(schema, value);
  if (!issue) throw new Error("Expected an issue");
  return describeValidationIssue(issue);
}

describe("fieldLabel", () => {
  it("turns schema keys into readable labels with common acronyms", () => {
    expect(fieldLabel("baseUrl")).toBe("Base URL");
    expect(fieldLabel("accessToken")).toBe("Access token");
    expect(fieldLabel("pullRequestId")).toBe("Pull request ID");
    expect(fieldLabel("provider_id")).toBe("Provider ID");
    expect(fieldLabel("apiKey")).toBe("API key");
  });
});

describe("describeValidationIssue", () => {
  it("describes generated Zod messages as sentences about the field", () => {
    expect(
      describe1(z.object({ name: z.string().trim().min(1) }), { name: "  " }),
    ).toBe("Name is required.");
    expect(describe1(z.object({ baseUrl: z.url() }), { baseUrl: "x" })).toBe(
      "Base URL must be a full URL, such as https://example.com.",
    );
    expect(
      describe1(z.object({ content: z.string().max(100_000) }), {
        content: "x".repeat(100_001),
      }),
    ).toBe("Content must be at most 100,000 characters.");
    expect(
      describe1(z.object({ provider: z.string().regex(/^[a-z]+$/) }), {
        provider: "My Provider",
      }),
    ).toBe("Provider contains characters that are not allowed.");
    expect(
      describe1(z.object({ pullRequestId: z.uuid() }), { pullRequestId: "x" }),
    ).toBe("Pull request ID is malformed.");
    expect(
      describe1(z.object({ count: z.number().min(2) }), { count: 1 }),
    ).toBe("Count must be at least 2.");
    expect(
      describe1(z.object({ mode: z.enum(["a", "b"]) }), { mode: "c" }),
    ).toBe("Mode must be one of: a, b.");
    expect(describe1(z.object({ name: z.string() }), {})).toBe(
      "Name is required.",
    );
  });

  it("names the rejected key of a record", () => {
    expect(
      describe1(
        z.object({
          headers: z.record(z.string().regex(/^[a-z-]+$/), z.string()),
        }),
        { headers: { "bad header": "x" } },
      ),
    ).toBe("Headers contains a name that is not allowed: “bad header”.");
    expect(
      describe1(
        z.object({
          headers: z.record(
            z
              .string()
              .regex(/^[a-z-]+$/, "Header names may not contain spaces"),
            z.string(),
          ),
        }),
        { headers: { "bad header": "x" } },
      ),
    ).toBe("Header names may not contain spaces: “bad header”.");
  });

  it("keeps messages the schema authored", () => {
    expect(
      describe1(z.object({ name: z.string().min(3, "Use a longer name") }), {
        name: "a",
      }),
    ).toBe("Use a longer name.");
    expect(
      describe1(
        z.object({ url: z.string() }).refine(() => false, {
          message: "Azure DevOps requires an organization URL",
          path: ["url"],
        }),
        { url: "" },
      ),
    ).toBe("Azure DevOps requires an organization URL.");
  });
});

describe("describeValidationIssues", () => {
  it("leads with the first issue and counts the other fields", () => {
    const issues = issuesFor(
      z.object({ a: z.string().min(1), b: z.url(), c: z.uuid() }),
      { a: "", b: "x", c: "y" },
    );
    expect(describeValidationIssues(issues)).toBe(
      "A is required. 2 other fields also need attention.",
    );
  });

  it("falls back to general copy without issues", () => {
    expect(describeValidationIssues([])).toBe(
      "Some values are not valid. Check them and try again.",
    );
  });
});

describe("parseSerializedValidationIssues", () => {
  it("recovers issues from a serialized Zod error message", () => {
    const error = z
      .object({ baseUrl: z.url() })
      .safeParse({ baseUrl: "not a url" }).error;
    const issues = parseSerializedValidationIssues(error?.message ?? "");
    expect(issues).toHaveLength(1);
    expect(describeValidationIssues(issues ?? [])).toBe(
      "Base URL must be a full URL, such as https://example.com.",
    );
  });

  it("ignores messages that are not serialized issues", () => {
    expect(parseSerializedValidationIssues("Token was rejected")).toBeNull();
    expect(parseSerializedValidationIssues("[1, 2]")).toBeNull();
    expect(parseSerializedValidationIssues("[not json]")).toBeNull();
  });
});

describe("validationProblem", () => {
  it("returns null for accepted values and names the field otherwise", () => {
    const schema = z.string().trim().min(1).max(4);
    expect(validationProblem(schema, "abc", "providerId")).toBeNull();
    expect(validationProblem(schema, "abcdef", "providerId")).toBe(
      "Provider ID must be at most 4 characters.",
    );
    expect(validationProblem(schema, "   ")).toBe("This value is required.");
  });
});
