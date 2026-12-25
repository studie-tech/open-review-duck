import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { aiPrompts, users } from "@/drizzle/schema";
import { db } from "~/server/db";
import { defaultAiPromptBody } from "./prompt-defaults";
import {
  loadAiPromptBodies,
  restoreAiPrompt,
  saveAiPrompt,
} from "./prompt-store";

const key = "explain.system";
const userId = `prompt-store-${randomUUID()}`;

beforeAll(async () => {
  await db.insert(users).values({ id: userId });
});

beforeEach(async () => {
  await db.delete(aiPrompts).where(eq(aiPrompts.key, key));
});

afterAll(async () => {
  await db.delete(aiPrompts).where(eq(aiPrompts.key, key));
  await db.delete(users).where(eq(users.id, userId));
});

describe("stored AI prompts", () => {
  it("replaces an untouched copy of an older default", async () => {
    await db.insert(aiPrompts).values({ key, body: "Older default" });

    const bodies = await loadAiPromptBodies(db);

    expect(bodies[key]).toBe(defaultAiPromptBody(key));
  });

  it("keeps an edit made on top of an untouched copy", async () => {
    await db.insert(aiPrompts).values({ key, body: "Older default" });
    await saveAiPrompt(db, { key, body: "Our wording", userId });

    const bodies = await loadAiPromptBodies(db);

    expect(bodies[key]).toBe("Our wording");
  });

  it.each([
    ["a new row", undefined],
    // A clock that runs ahead leaves the row dated after the edit.
    ["an untouched copy", new Date(Date.now() + 60_000)],
  ])("keeps an edit to %s after its author is deleted", async (_name, date) => {
    if (date) {
      await db.insert(aiPrompts).values({
        key,
        body: "Older default",
        createdAt: date,
        updatedAt: date,
      });
    }
    const authorId = `prompt-store-${randomUUID()}`;
    await db.insert(users).values({ id: authorId });
    await saveAiPrompt(db, { key, body: "Our wording", userId: authorId });
    await db.delete(users).where(eq(users.id, authorId));

    const bodies = await loadAiPromptBodies(db);

    expect(bodies[key]).toBe("Our wording");
  });

  it("stores nothing for a restored prompt or one saved as the default", async () => {
    await saveAiPrompt(db, { key, body: "Our wording", userId });
    await restoreAiPrompt(db, key);
    await expect(db.$count(aiPrompts, eq(aiPrompts.key, key))).resolves.toBe(0);

    await saveAiPrompt(db, { key, body: "Our wording", userId });
    await saveAiPrompt(db, { key, body: defaultAiPromptBody(key), userId });
    await expect(db.$count(aiPrompts, eq(aiPrompts.key, key))).resolves.toBe(0);
  });
});
