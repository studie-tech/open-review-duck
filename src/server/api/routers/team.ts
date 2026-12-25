import { TRPCError } from "@trpc/server";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  users,
  workspaceInvitations,
  workspaceMembers,
  workspaces,
} from "@/drizzle/schema";
import { canAdministerWorkspace, INVITABLE_ROLES } from "~/lib/workspace-roles";
import type { db as database } from "~/server/db";
import { isLocalDeployment } from "~/server/deployment";
import { enforceRateLimit } from "~/server/security/rate-limit";
import {
  requireCurrentWorkspaceAdministrator,
  requireWorkspaceMembership,
} from "~/server/workspaces/access";
import {
  currentWorkspace,
  ensureCurrentWorkspace,
} from "~/server/workspaces/service";
import {
  acceptInvitation,
  changeMemberRole,
  createInvitation,
  describeInvitation,
  openInvitations,
  removeMember,
  workspaceTeam,
} from "~/server/workspaces/team";
import { createTRPCRouter, protectedProcedure } from "../trpc";

/** Most invitations one workspace can have open at a time. */
const OPEN_INVITATION_LIMIT = 50;

const token = z.string().min(20).max(100);
const role = z.enum(INVITABLE_ROLES);
const member = z.object({ userId: z.string().min(1).max(255) });

/** Slows down anyone trying invitation tokens. */
function limitTokenAttempts(db: typeof database, userId: string) {
  return enforceRateLimit(db, `workspace-invitation:${userId}`, 30, 60_000);
}

/** The people of the workspace the caller works in, and who else may join. */
export const teamRouter = createTRPCRouter({
  /** Lists every workspace the caller belongs to and marks the current one. */
  workspaces: protectedProcedure.query(async ({ ctx }) => {
    const { workspace: current } = await currentWorkspace(
      ctx.db,
      ctx.auth.userId,
    );
    const rows = await ctx.db
      .select({
        id: workspaces.id,
        name: workspaces.name,
        role: workspaceMembers.role,
      })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
      .where(eq(workspaceMembers.userId, ctx.auth.userId))
      .orderBy(asc(workspaces.name), asc(workspaces.id));
    return rows.map((row) => ({ ...row, current: row.id === current.id }));
  }),

  switchTo: protectedProcedure
    .input(z.object({ workspaceId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await requireWorkspaceMembership(
        ctx.db,
        input.workspaceId,
        ctx.auth.userId,
      );
      await ctx.db
        .update(users)
        .set({ activeWorkspaceId: input.workspaceId })
        .where(eq(users.id, ctx.auth.userId));
    }),

  current: protectedProcedure.query(async ({ ctx }) => {
    const { role: ownRole, workspace } = await currentWorkspace(
      ctx.db,
      ctx.auth.userId,
    );
    const administrator = canAdministerWorkspace(ownRole);
    const [members, invitations] = await Promise.all([
      workspaceTeam(ctx.db, workspace.id),
      administrator ? openInvitations(ctx.db, workspace.id) : [],
    ]);
    return {
      administrator,
      invitations,
      members,
      name: workspace.name,
      viewerId: ctx.auth.userId,
      workspaceId: workspace.id,
    };
  }),

  rename: protectedProcedure
    .input(z.object({ name: z.string().trim().min(1).max(120) }))
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      await ctx.db
        .update(workspaces)
        .set({ name: input.name })
        .where(eq(workspaces.id, workspace.id));
    }),

  /** Creates an invitation; its token is returned here and never again. */
  invite: protectedProcedure
    .input(z.object({ role }))
    .mutation(async ({ ctx, input }) => {
      if (isLocalDeployment()) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "A local ReviewDuck has a single reviewer.",
        });
      }
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      const open = await openInvitations(ctx.db, workspace.id);
      if (open.length >= OPEN_INVITATION_LIMIT) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Revoke an open invitation before you create another one.",
        });
      }
      return {
        token: await createInvitation(ctx.db, {
          createdBy: ctx.auth.userId,
          role: input.role,
          workspaceId: workspace.id,
        }),
      };
    }),

  revokeInvitation: protectedProcedure
    .input(z.object({ invitationId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      await ctx.db
        .delete(workspaceInvitations)
        .where(
          and(
            eq(workspaceInvitations.id, input.invitationId),
            eq(workspaceInvitations.workspaceId, workspace.id),
          ),
        );
    }),

  /** Describes the invitation behind a link, or null when it cannot be used. */
  invitation: protectedProcedure
    .input(z.object({ token }))
    .query(async ({ ctx, input }) => {
      await limitTokenAttempts(ctx.db, ctx.auth.userId);
      return describeInvitation(ctx.db, {
        token: input.token,
        userId: ctx.auth.userId,
      });
    }),

  accept: protectedProcedure
    .input(z.object({ token }))
    .mutation(async ({ ctx, input }) => {
      await limitTokenAttempts(ctx.db, ctx.auth.userId);
      // A first visit through an invitation still gets a workspace of its own
      // to fall back on after leaving the shared one.
      await ensureCurrentWorkspace(ctx.db, ctx.auth.userId);
      await acceptInvitation(ctx.db, {
        token: input.token,
        userId: ctx.auth.userId,
      });
    }),

  changeRole: protectedProcedure
    .input(member.extend({ role }))
    .mutation(async ({ ctx, input }) => {
      const workspace = await requireCurrentWorkspaceAdministrator(
        ctx.db,
        ctx.auth.userId,
      );
      await changeMemberRole(ctx.db, { ...input, workspaceId: workspace.id });
    }),

  /** Removes a member. Anyone but the owner can also remove themselves. */
  remove: protectedProcedure.input(member).mutation(async ({ ctx, input }) => {
    const workspace =
      input.userId === ctx.auth.userId
        ? await ensureCurrentWorkspace(ctx.db, ctx.auth.userId)
        : await requireCurrentWorkspaceAdministrator(ctx.db, ctx.auth.userId);
    await removeMember(ctx.db, {
      userId: input.userId,
      workspaceId: workspace.id,
    });
  }),
});
