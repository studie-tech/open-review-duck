"use client";

import { createContext, type ReactNode, useContext } from "react";
import { canAdministerWorkspace } from "~/lib/workspace-roles";
import type { RouterOutputs } from "~/trpc/react";

const AdministratorContext = createContext(true);

/** Tells the settings below it whether the viewer runs the workspace. */
export function WorkspaceAccessProvider({
  children,
  workspaces,
}: {
  children: ReactNode;
  /** Every workspace of the viewer; empty where there is only one reviewer. */
  workspaces: RouterOutputs["team"]["workspaces"];
}) {
  const current = workspaces.find((workspace) => workspace.current);
  return (
    <AdministratorContext.Provider
      value={!current || canAdministerWorkspace(current.role)}
    >
      {children}
    </AdministratorContext.Provider>
  );
}

/**
 * Tells whether the viewer may change the shared settings of the workspace.
 * The server decides; this only keeps controls that would be refused away.
 */
export function useWorkspaceAdministrator() {
  return useContext(AdministratorContext);
}
