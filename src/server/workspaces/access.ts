import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { workspaceMembers } from "@/drizzle/schema";
import { canAdministerWorkspace } from "~/lib/workspace-roles";
import type { db as database } from "~/server/db";
import { currentWorkspace } from "./service";

type Database = typeof database;

/** Rejects roles that may not change credentials or shared workspace state. */
function assertAdministrativeRole(role: string) {
  if (!canAdministerWorkspace(role)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Workspace administrator access required",
    });
  }
}

/** Loads a workspace only when the user is an active member. */
export async function requireWorkspaceMembership(
  db: Database,
  workspaceId: string,
  userId: string,
) {
  const membership = await db.query.workspaceMembers.findFirst({
    where: and(
      eq(workspaceMembers.workspaceId, workspaceId),
      eq(workspaceMembers.userId, userId),
    ),
  });
  if (!membership) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Workspace access denied",
    });
  }
  return membership;
}

/** Requires permission to change credentials or other shared workspace state. */
export async function requireWorkspaceAdministrator(
  db: Database,
  workspaceId: string,
  userId: string,
) {
  const membership = await requireWorkspaceMembership(db, workspaceId, userId);
  assertAdministrativeRole(membership.role);
  return membership;
}

/** Requires administrator rights in the workspace the caller works in. */
export async function requireCurrentWorkspaceAdministrator(
  db: Database,
  userId: string,
) {
  const { role, workspace } = await currentWorkspace(db, userId);
  assertAdministrativeRole(role);
  return workspace;
}
