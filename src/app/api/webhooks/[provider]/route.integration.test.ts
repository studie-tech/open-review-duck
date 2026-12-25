import { createHmac, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  providerConnections,
  providerWebhooks,
  pullRequests,
  repositories,
  users,
  webhookDeliveries,
  workspaces,
} from "@/drizzle/schema";
import { db } from "~/server/db";
import { sealVaultSecret } from "~/server/security/vault";
import { createMovedCodeFixture } from "~/test/moved-code-fixture";
import { POST } from "./route.saas";

const sync = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("~/server/workflows/service", async (original) => ({
  ...(await original<object>()),
  startPullRequestSync: sync.start,
}));

const secret = "a-secure-bitbucket-webhook-secret";
const hookId = randomUUID();
const repositoryUuid = `{${randomUUID()}}`;
let fixture: Awaited<ReturnType<typeof createMovedCodeFixture>>;
let number: number;
let repositoryId: string;

/** Delivers an event the way Bitbucket does, signed with the hook's secret. */
function deliver(
  event: string,
  input: { delivery?: string; repository?: string; secret?: string } = {},
) {
  const body = JSON.stringify({
    repository: { uuid: input.repository ?? repositoryUuid },
    pullrequest: {
      id: number,
      updated_on: new Date().toISOString().replace("Z", "+00:00"),
    },
  });
  const signature = createHmac("sha256", input.secret ?? secret)
    .update(body)
    .digest("hex");
  return POST(
    new Request(
      `https://reviewduck.example/api/webhooks/bitbucket?hook=${hookId}`,
      {
        method: "POST",
        body,
        headers: {
          "x-event-key": event,
          "x-hub-signature": `sha256=${signature}`,
          "x-request-uuid": input.delivery ?? randomUUID(),
        },
      },
    ),
    { params: Promise.resolve({ provider: "bitbucket" }) },
  );
}

beforeAll(async () => {
  fixture = await createMovedCodeFixture();
  const pullRequest = await db.query.pullRequests.findFirst({
    where: eq(pullRequests.id, fixture.pullRequestId),
    with: { repository: true },
  });
  if (!pullRequest) throw new Error("Fixture missing");
  const { repository } = pullRequest;
  repositoryId = repository.id;
  number = pullRequest.number;
  await db
    .update(providerConnections)
    .set({ provider: "bitbucket", credentialKind: "pat" })
    .where(eq(providerConnections.id, repository.connectionId));
  await db
    .update(repositories)
    .set({ externalId: `{${randomUUID()}}/${repositoryUuid}` })
    .where(eq(repositories.id, repository.id));
  await db.insert(providerWebhooks).values({
    id: hookId,
    repositoryId: repository.id,
    provider: "bitbucket",
    encryptedSecret: await sealVaultSecret(
      {
        workspaceId: fixture.workspaceId,
        recordId: hookId,
        provider: "bitbucket-webhook",
      },
      secret,
    ),
  });
});

afterAll(async () => {
  await db
    .delete(webhookDeliveries)
    .where(eq(webhookDeliveries.provider, "bitbucket"));
  await db
    .delete(pullRequests)
    .where(eq(pullRequests.id, fixture.pullRequestId));
  await db.delete(workspaces).where(eq(workspaces.id, fixture.workspaceId));
  await db.delete(users).where(eq(users.id, fixture.ownerId));
});

it("synchronizes a pull request once for each push Bitbucket reports", async () => {
  sync.start.mockResolvedValue({ id: "sync" });
  const delivery = randomUUID();
  expect((await deliver("pullrequest:push", { delivery })).status).toBe(202);
  await expect(
    (await deliver("pullrequest:push", { delivery })).json(),
  ).resolves.toEqual({ duplicate: true });
  expect(sync.start).toHaveBeenCalledOnce();
  expect(sync.start).toHaveBeenCalledWith(
    db,
    expect.objectContaining({
      repositoryId,
      pullRequestNumber: number,
    }),
  );
});

it("refuses a wrong signature and another repository", async () => {
  expect(
    (await deliver("pullrequest:push", { secret: "somebody else's" })).status,
  ).toBe(401);
  expect(
    (await deliver("pullrequest:push", { repository: `{${randomUUID()}}` }))
      .status,
  ).toBe(400);
});

it("ignores events that change nothing in a review", async () => {
  await expect(
    (await deliver("pullrequest:comment_created")).json(),
  ).resolves.toEqual({ ignored: true });
});

it("records a merge without reading the pull request again", async () => {
  sync.start.mockClear();
  await expect(
    (await deliver("pullrequest:fulfilled")).json(),
  ).resolves.toMatchObject({ processed: true, state: "merged" });
  const [pullRequest] = await db
    .select({ state: pullRequests.state })
    .from(pullRequests)
    .where(eq(pullRequests.id, fixture.pullRequestId));
  expect(pullRequest?.state).toBe("merged");
  expect(sync.start).not.toHaveBeenCalled();
});
