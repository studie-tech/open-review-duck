/** What a member may do in a workspace. */
export type WorkspaceRole = "owner" | "admin" | "member";

/** Roles that can be given out; a workspace has one owner, who created it. */
export const INVITABLE_ROLES = ["member", "admin"] as const;
export type InvitableRole = (typeof INVITABLE_ROLES)[number];

/** Names a role and says what it allows. */
export const workspaceRoles: Record<
  WorkspaceRole,
  { label: string; description: string }
> = {
  owner: {
    label: "Owner",
    description: "Created the workspace and can do everything in it.",
  },
  admin: {
    label: "Admin",
    description: "Also manages connections, repositories, and the team.",
  },
  member: {
    label: "Member",
    description:
      "Reviews, comments, and merges through the workspace's connections.",
  },
};

/** Whether a role may change connections, repositories, and the team. */
export function canAdministerWorkspace(role: string) {
  return role === "owner" || role === "admin";
}
