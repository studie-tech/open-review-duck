import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, gt, isNull, lt, ne, sql } from "drizzle-orm";
import {
  providerConnections,
  repositories,
  users,
  workspaceInvitations,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import type { InvitableRole, WorkspaceRole } from "~/lib/workspace-roles";
import type { db as database } from "~/server/db";
import { deleteUserProviderCredential } from "~/server/providers/user-credentials";
import { queueSharedPullRequests } from "~/server/review/shared-queue";

type Database = typeof database;

/** How long an invitation link can be used. */
const INVITATION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** Hashes an invitation token, which is stored only in this form. */
function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

/** Keeps invitations that nobody has used and that have not run out. */
function isOpenInvitation(now: Date) {
  return and(
    isNull(workspaceInvitations.acceptedAt),
    gt(workspaceInvitations.expiresAt, now),
  );
}

/** Lists the people in a workspace, the owner first, then by joining date. */
export function workspaceTeam(db: Database, workspaceId: string) {
  return db
    .select({
      userId: workspaceMembers.userId,
      role: sql<WorkspaceRole>`${workspaceMembers.role}`,
      joinedAt: workspaceMembers.createdAt,
      displayName: users.displayName,
      email: users.email,
      imageUrl: users.imageUrl,
    })
    .from(workspaceMembers)
    .innerJoin(users, eq(workspaceMembers.userId, users.id))
    .where(eq(workspaceMembers.workspaceId, workspaceId))
    .orderBy(
      sql`${workspaceMembers.role} <> 'owner'`,
      asc(workspaceMembers.createdAt),
      asc(workspaceMembers.userId),
    );
}

/** Lists the invitations of a workspace that can still be used. */
export function openInvitations(db: Database, workspaceId: string) {
  return db
    .select({
      id: workspaceInvitations.id,
      role: sql<InvitableRole>`${workspaceInvitations.role}`,
      createdAt: workspaceInvitations.createdAt,
      expiresAt: workspaceInvitations.expiresAt,
    })
    .from(workspaceInvitations)
    .where(
      and(
        eq(workspaceInvitations.workspaceId, workspaceId),
        isOpenInvitation(new Date()),
      ),
    )
    .orderBy(asc(workspaceInvitations.createdAt));
}

/** Creates an invitation and returns the token its link carries, once. */
export async function createInvitation(
  db: Database,
  input: { createdBy: string; role: InvitableRole; workspaceId: string },
) {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  await db
    .delete(workspaceInvitations)
    .where(
      and(
        eq(workspaceInvitations.workspaceId, input.workspaceId),
        lt(workspaceInvitations.expiresAt, now),
      ),
    );
  await db.insert(workspaceInvitations).values({
    ...input,
    tokenHash: hashToken(token),
    expiresAt: new Date(now.getTime() + INVITATION_LIFETIME_MS),
  });
  return token;
}

/** Describes an open invitation to the person who followed its link. */
export async function describeInvitation(
  db: Database,
  { token, userId }: { token: string; userId: string },
) {
  const [invitation] = await db
    .select({
      role: sql<InvitableRole>`${workspaceInvitations.role}`,
      workspaceId: workspaceInvitations.workspaceId,
      workspaceName: workspaces.name,
      invitedBy: users.displayName,
      members:
        sql<number>`(select count(*) from ${workspaceMembers} where ${workspaceMembers.workspaceId} = ${workspaceInvitations.workspaceId})`.mapWith(
          Number,
        ),
      alreadyMember: sql<boolean>`exists (select 1 from ${workspaceMembers} where ${workspaceMembers.workspaceId} = ${workspaceInvitations.workspaceId} and ${workspaceMembers.userId} = ${userId})`,
    })
    .from(workspaceInvitations)
    .innerJoin(workspaces, eq(workspaceInvitations.workspaceId, workspaces.id))
    .innerJoin(users, eq(workspaceInvitations.createdBy, users.id))
    .where(
      and(
        eq(workspaceInvitations.tokenHash, hashToken(token)),
        isOpenInvitation(new Date()),
      ),
    );
  return invitation ?? null;
}

/**
 * Uses an invitation: the person joins the workspace, starts working in it,
 * and finds its open pull requests in their inbox. Someone who already belongs
 * to it keeps their role, and the invitation stays open for someone else.
 */
export async function acceptInvitation(
  db: Database,
  { token, userId }: { token: string; userId: string },
) {
  const workspaceId = await db.transaction(async (tx) => {
    const now = new Date();
    const [invitation] = await tx
      .select()
      .from(workspaceInvitations)
      .where(
        and(
          eq(workspaceInvitations.tokenHash, hashToken(token)),
          isOpenInvitation(now),
        ),
      )
      .for("update");
    if (!invitation) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message:
          "This invitation has expired or was already used. Ask for a new link.",
      });
    }
    const [joined] = await tx
      .insert(workspaceMembers)
      .values({
        workspaceId: invitation.workspaceId,
        userId,
        role: invitation.role,
      })
      .onConflictDoNothing()
      .returning({ userId: workspaceMembers.userId });
    if (joined) {
      await tx
        .update(workspaceInvitations)
        .set({ acceptedAt: now })
        .where(eq(workspaceInvitations.id, invitation.id));
    }
    await tx
      .update(users)
      .set({ activeWorkspaceId: invitation.workspaceId })
      .where(eq(users.id, userId));
    return invitation.workspaceId;
  });
  await queueSharedPullRequests(db, { userId, workspaceId });
}

/** Changes what a member may do. The owner's role never changes. */
export async function changeMemberRole(
  db: Database,
  input: { role: InvitableRole; userId: string; workspaceId: string },
) {
  const [changed] = await db
    .update(workspaceMembers)
    .set({ role: input.role })
    .where(
      and(
        eq(workspaceMembers.workspaceId, input.workspaceId),
        eq(workspaceMembers.userId, input.userId),
        ne(workspaceMembers.role, "owner"),
      ),
    )
    .returning({ userId: workspaceMembers.userId });
  if (!changed) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Member not found" });
  }
}

/**
 * Takes a member out of a workspace.
 *
 * Their own provider credentials for its connections are revoked, automatic
 * reviews they pay for stop, and pull requests that arrived through them go to
 * the owner. What they reviewed and wrote stays.
 */
export async function removeMember(
  db: Database,
  { userId, workspaceId }: { userId: string; workspaceId: string },
) {
  await db.transaction(async (tx) => {
    const [removed] = await tx
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, userId),
          ne(workspaceMembers.role, "owner"),
        ),
      )
      .returning({ userId: workspaceMembers.userId });
    if (!removed) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Member not found" });
    }
    await tx
      .update(repositories)
      .set({
        intakeOwnerId: sql`(select ${workspaces.ownerId} from ${workspaces} where ${workspaces.id} = ${workspaceId})`,
      })
      .where(
        and(
          eq(repositories.workspaceId, workspaceId),
          eq(repositories.intakeOwnerId, userId),
        ),
      );
    await tx
      .update(repositories)
      .set({ automaticReviewUserId: null, automaticReviewEnabledAt: null })
      .where(
        and(
          eq(repositories.workspaceId, workspaceId),
          eq(repositories.automaticReviewUserId, userId),
        ),
      );
    await tx
      .update(users)
      .set({ activeWorkspaceId: null })
      .where(
        and(eq(users.id, userId), eq(users.activeWorkspaceId, workspaceId)),
      );
  });
  const connections = await db.query.providerConnections.findMany({
    where: eq(providerConnections.workspaceId, workspaceId),
  });
  for (const connection of connections) {
    await deleteUserProviderCredential(db, userId, connection);
  }
}
