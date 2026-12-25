import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  pullRequests,
  reviewDigests,
  reviewQueueItems,
  users,
} from "@/drizzle/schema";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { sendDueReviewDigests } from "~/server/digests/service";
import { createMovedCodeFixture } from "~/test/moved-code-fixture";
import { digestRouter } from "./digest";

const remote = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("~/server/security/remote-url", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/security/remote-url")>()),
  safeRemoteFetch: remote.fetch,
}));

vi.mock("~/env", async (importOriginal) => {
  const { env } = await importOriginal<typeof import("~/env")>();
  return { env: { ...env, APP_URL: "https://reviewduck.example" } };
});

const webhookUrl = "https://hooks.chat.example/services/secret-path";
/** Tuesday at ten in the morning, UTC. */
const tuesday = new Date("2026-03-10T10:00:00Z");
const deadline = Number.POSITIVE_INFINITY;

let pullRequestId: string;
let userId: string;

/** Calls the digest procedures as the fixture's reviewer. */
function caller() {
  return createCallerFactory(digestRouter)({
    db,
    auth: { userId, has: () => true },
    headers: new Headers(),
  });
}

/** Reads the texts posted so far. */
function posted() {
  return remote.fetch.mock.calls.map(([url, init]) => [
    url,
    (JSON.parse(init.body) as { text: string }).text.split("\n")[0],
  ]);
}

beforeAll(async () => {
  ({ ownerId: userId, pullRequestId } = await createMovedCodeFixture());
  await db
    .insert(reviewQueueItems)
    .values({
      pullRequestId,
      userId,
      source: "assigned",
    })
    .onConflictDoNothing();
});

beforeEach(async () => {
  remote.fetch.mockReset().mockImplementation(async () => new Response("ok"));
  await db.delete(reviewDigests).where(eq(reviewDigests.userId, userId));
});

afterAll(async () => {
  await db.delete(pullRequests).where(eq(pullRequests.id, pullRequestId));
  await db.delete(users).where(eq(users.id, userId));
});

it("confirms a webhook before it keeps it, sealed", async () => {
  remote.fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const input = { enabled: true, hour: 9, timeZone: "UTC", webhookUrl };
  await expect(caller().save(input)).rejects.toThrow(
    "The webhook answered with status 404.",
  );
  await expect(caller().current()).resolves.toBeNull();

  await caller().save(input);
  await expect(caller().current()).resolves.toEqual({
    enabled: true,
    hour: 9,
    lastError: null,
    lastSentAt: null,
    timeZone: "UTC",
    webhookHost: "hooks.chat.example",
  });
  const stored = await db.query.reviewDigests.findFirst({
    where: eq(reviewDigests.userId, userId),
  });
  expect(JSON.stringify(stored)).not.toContain("secret-path");
});

it("sends a due digest once and keeps a failure for the reviewer", async () => {
  await caller().save({ enabled: true, hour: 9, timeZone: "UTC", webhookUrl });
  await db
    .update(reviewDigests)
    .set({ lastRunOn: "2026-03-09" })
    .where(eq(reviewDigests.userId, userId));
  remote.fetch.mockClear();

  await Promise.all([
    sendDueReviewDigests(db, { deadline, now: tuesday }),
    sendDueReviewDigests(db, { deadline, now: tuesday }),
  ]);
  expect(posted()).toEqual([[webhookUrl, "*1 pull request waits for you*"]]);
  await expect(caller().current()).resolves.toMatchObject({
    lastSentAt: tuesday,
    lastError: null,
  });

  remote.fetch.mockResolvedValueOnce(new Response(null, { status: 410 }));
  await sendDueReviewDigests(db, {
    deadline,
    now: new Date("2026-03-11T10:00:00Z"),
  });
  await expect(caller().current()).resolves.toMatchObject({
    lastSentAt: tuesday,
    lastError: "The webhook answered with status 410.",
  });
});

it("sends nothing while paused", async () => {
  await caller().save({ enabled: true, hour: 9, timeZone: "UTC", webhookUrl });
  await caller().save({ enabled: false, hour: 9, timeZone: "UTC" });
  await db
    .update(reviewDigests)
    .set({ lastRunOn: null })
    .where(eq(reviewDigests.userId, userId));
  remote.fetch.mockClear();
  await sendDueReviewDigests(db, { deadline, now: tuesday });
  expect(remote.fetch).not.toHaveBeenCalled();
});
