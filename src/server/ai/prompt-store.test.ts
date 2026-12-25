import { describe, expect, it, vi } from "vitest";
import type { db as database } from "~/server/db";
import { defaultAiPromptBodies, defaultAiPromptBody } from "./prompt-defaults";
import { listAiPrompts, loadAiPromptBodies } from "./prompt-store";

/** Creates the prompt-store surface of the database around one stored read. */
function promptDatabase(findMany: ReturnType<typeof vi.fn>) {
  return { query: { aiPrompts: { findMany } } } as unknown as typeof database;
}

describe("AI prompt loading", () => {
  it("uses the shipped defaults when nothing is stored", async () => {
    const db = promptDatabase(vi.fn().mockResolvedValue([]));

    await expect(loadAiPromptBodies(db)).resolves.toEqual(
      defaultAiPromptBodies(),
    );
  });

  it("overlays administrator edits on the shipped defaults", async () => {
    const key = "semantic.cluster.system";
    const db = promptDatabase(
      vi.fn().mockResolvedValue([{ key, body: "Administrator override" }]),
    );

    await expect(loadAiPromptBodies(db)).resolves.toEqual({
      ...defaultAiPromptBodies(),
      [key]: "Administrator override",
    });
  });

  it("ignores stored keys the catalog does not know", async () => {
    const db = promptDatabase(
      vi
        .fn()
        .mockResolvedValue([{ key: "unknown.prompt", body: "Unknown body" }]),
    );

    await expect(loadAiPromptBodies(db)).resolves.not.toHaveProperty(
      "unknown.prompt",
    );
  });

  it("marks only edited prompts as modified", async () => {
    const key = "explain.system";
    const db = promptDatabase(
      vi.fn().mockResolvedValue([{ key, body: "Administrator override" }]),
    );

    const prompts = await listAiPrompts(db);

    expect(prompts.filter((prompt) => prompt.modified)).toEqual([
      expect.objectContaining({
        key,
        body: "Administrator override",
        defaultBody: defaultAiPromptBody(key),
      }),
    ]);
  });

  it("propagates database failures", async () => {
    const failure = new Error("prompt rows cannot be read");
    const db = promptDatabase(vi.fn().mockRejectedValue(failure));

    await expect(loadAiPromptBodies(db)).rejects.toBe(failure);
    await expect(listAiPrompts(db)).rejects.toBe(failure);
  });
});
