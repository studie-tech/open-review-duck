import type { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { db as database } from "~/server/db";
import { requireCurrentWorkspaceAdministrator } from "./access";
import { ensureCurrentWorkspace } from "./service";

const mocks = vi.hoisted(() => ({
  isLocalDeployment: vi.fn(() => true),
}));

vi.mock("~/server/deployment", () => ({
  isLocalDeployment: mocks.isLocalDeployment,
}));
vi.mock("@clerk/nextjs/server", () => ({ clerkClient: vi.fn() }));

type Database = typeof database;

interface FakeMembership {
  role: string;
  isAdmin: boolean;
}

/** Serves one stored membership and records every promotion write. */
function createFakeDb({ role, isAdmin }: FakeMembership) {
  const updates: Record<string, unknown>[] = [];
  const db = {
    query: {
      workspaceMembers: {
        findMany: async () => [
          {
            role,
            user: { activeWorkspaceId: null, isAdmin },
            workspace: { id: "workspace-1" },
            workspaceId: "workspace-1",
          },
        ],
      },
    },
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          updates.push(values);
          return [];
        },
      }),
    }),
  };
  return { db: db as unknown as Database, updates };
}

beforeEach(() => {
  mocks.isLocalDeployment.mockReturnValue(true);
});

describe("ensureCurrentWorkspace", () => {
  it("promotes a local owner who is not an admin yet", async () => {
    const { db, updates } = createFakeDb({ role: "owner", isAdmin: false });
    await expect(ensureCurrentWorkspace(db, "reviewer-1")).resolves.toEqual({
      id: "workspace-1",
    });
    expect(updates).toEqual([{ isAdmin: true }]);
  });

  it("writes nothing when the local owner is already an admin", async () => {
    const { db, updates } = createFakeDb({ role: "owner", isAdmin: true });
    await ensureCurrentWorkspace(db, "reviewer-1");
    expect(updates).toEqual([]);
  });

  it("leaves hosted owners alone", async () => {
    mocks.isLocalDeployment.mockReturnValue(false);
    const { db, updates } = createFakeDb({ role: "owner", isAdmin: false });
    await ensureCurrentWorkspace(db, "reviewer-1");
    expect(updates).toEqual([]);
  });
});

describe("requireCurrentWorkspaceAdministrator", () => {
  it("returns the workspace to an owner without a second lookup", async () => {
    const { db } = createFakeDb({ role: "owner", isAdmin: true });
    await expect(
      requireCurrentWorkspaceAdministrator(db, "reviewer-1"),
    ).resolves.toEqual({ id: "workspace-1" });
  });

  it("rejects a plain member", async () => {
    const { db } = createFakeDb({ role: "member", isAdmin: false });
    await expect(
      requireCurrentWorkspaceAdministrator(db, "reviewer-1"),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Workspace administrator access required",
    } satisfies Partial<TRPCError>);
  });
});
