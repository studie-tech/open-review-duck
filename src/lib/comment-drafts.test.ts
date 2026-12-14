import { describe, expect, it } from "vitest";
import {
  commentDraftKey,
  publishedFromComposer,
  readCommentDraft,
  writeCommentDraft,
} from "./comment-drafts";

/** Builds an in-memory stand-in for `window.localStorage`. */
function memoryStorage() {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
    values,
  };
}

const line = { pullRequest: "pr-1", path: "src/app.ts", line: 22 };

describe("comment drafts", () => {
  it("keeps a line draft until it is cleared", () => {
    const storage = memoryStorage();
    writeCommentDraft(storage, line, "Please rename this");
    expect(readCommentDraft(storage, line)).toBe("Please rename this");

    writeCommentDraft(storage, line, "  ");
    expect(readCommentDraft(storage, line)).toBe("");
    expect(storage.values.size).toBe(0);
  });

  it("keeps line comments and conversation replies apart", () => {
    const storage = memoryStorage();
    const reply = { pullRequest: "pr-1", threadExternalId: "thread-9" };
    writeCommentDraft(storage, line, "Line note");
    writeCommentDraft(storage, reply, "Reply text");

    expect(readCommentDraft(storage, line)).toBe("Line note");
    expect(readCommentDraft(storage, reply)).toBe("Reply text");
    expect(commentDraftKey(line)).not.toBe(commentDraftKey(reply));
    expect(readCommentDraft(storage, { ...line, path: "src/other.ts" })).toBe(
      "",
    );
  });

  it("drops drafts untouched for more than a month when a new one is saved", () => {
    const storage = memoryStorage();
    const day = 24 * 60 * 60 * 1000;
    writeCommentDraft(storage, line, "Old", 0);
    writeCommentDraft(storage, { ...line, line: 30 }, "Fresh", 31 * day);

    expect(readCommentDraft(storage, line, 31 * day)).toBe("");
    expect(readCommentDraft(storage, { ...line, line: 30 }, 31 * day)).toBe(
      "Fresh",
    );
  });

  it("frees space held by expired drafts before saving a new one", () => {
    const storage = memoryStorage();
    const day = 24 * 60 * 60 * 1000;
    writeCommentDraft(storage, line, "Old", 0);
    const full = {
      ...storage,
      get length() {
        return storage.length;
      },
      setItem: (key: string, value: string) => {
        if (storage.values.size > 0) throw new Error("QuotaExceededError");
        storage.setItem(key, value);
      },
    };
    writeCommentDraft(full, { ...line, line: 30 }, "Fresh", 31 * day);

    expect(readCommentDraft(storage, { ...line, line: 30 }, 31 * day)).toBe(
      "Fresh",
    );
    expect(storage.values.size).toBe(1);
  });

  it("does not return a draft older than a month even before pruning runs", () => {
    const storage = memoryStorage();
    const day = 24 * 60 * 60 * 1000;
    writeCommentDraft(storage, line, "Old", 0);

    expect(readCommentDraft(storage, line, 30 * day)).toBe("Old");
    expect(readCommentDraft(storage, line, 31 * day)).toBe("");
  });

  it("tolerates unavailable or damaged storage", () => {
    expect(readCommentDraft(undefined, line)).toBe("");
    const storage = memoryStorage();
    storage.setItem(commentDraftKey(line), "{not json");
    expect(readCommentDraft(storage, line)).toBe("");
    const throwing = {
      ...memoryStorage(),
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(() => writeCommentDraft(throwing, line, "Text")).not.toThrow();
  });

  it("treats only comments without an AI source as composer posts", () => {
    expect(publishedFromComposer({})).toBe(true);
    expect(publishedFromComposer({ aiJobId: "job-1" })).toBe(false);
  });
});
