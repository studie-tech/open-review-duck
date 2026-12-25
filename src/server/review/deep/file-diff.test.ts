import { expect, it } from "vitest";
import type { DeepReviewContext } from "./context";
import { readFileDiff } from "./file-diff";

/** Stands in for a review that can read these versions of a file. */
function contextOf(file: {
  current?: string;
  previous?: string;
  /** Whether the newest revision still has the file. */
  exists: boolean;
}) {
  return {
    readFile: async () =>
      file.current === undefined ? undefined : { source: file.current },
    readPreviousSource: async () => file.previous,
    changedFile: () => ({ currentBlob: file.exists ? {} : null }),
    sourceDecision: async () => ({ allowed: true }),
  } as unknown as DeepReviewContext;
}

it("shows what changed in a file", async () => {
  const context = contextOf({ current: "b\n", previous: "a\n", exists: true });
  await expect(readFileDiff(context, "a.ts")).resolves.toEqual({
    text: expect.stringContaining("-a\n+b"),
    truncated: false,
  });
});

it("shows a removed file, but takes none for removed that is too large", async () => {
  await expect(
    readFileDiff(contextOf({ previous: "a\n", exists: false }), "a.ts"),
  ).resolves.toMatchObject({ text: expect.stringContaining("-a") });
  await expect(
    readFileDiff(contextOf({ previous: "a\n", exists: true }), "a.ts"),
  ).resolves.toBeUndefined();
});
