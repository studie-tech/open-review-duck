"use client";

import { ChevronsUpDown } from "lucide-react";
import { toast } from "sonner";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";

/** Names the current workspace and switches to another one. */
export function WorkspaceSwitcher({
  className,
  workspaces,
}: {
  className?: string;
  workspaces: RouterOutputs["team"]["workspaces"];
}) {
  const switchTo = api.team.switchTo.useMutation({
    // A full load drops everything cached for the previous workspace.
    onSuccess: () => window.location.assign("/dashboard"),
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  const pending = switchTo.isPending || switchTo.isSuccess;
  return (
    <label className={cn("relative block", className)}>
      <span className="sr-only">Workspace</span>
      <select
        value={
          (pending && switchTo.variables?.workspaceId) ||
          workspaces.find(({ current }) => current)?.id
        }
        disabled={pending}
        onChange={(event) =>
          switchTo.mutate({ workspaceId: event.target.value })
        }
        className="bg-surface text-cloud hover:border-line-strong focus-visible:ring-2 focus-visible:ring-lime/40 h-10 w-full cursor-pointer appearance-none truncate rounded-xl border border-line pr-9 pl-3 text-sm outline-none transition disabled:cursor-wait disabled:opacity-60"
      >
        {workspaces.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
      <ChevronsUpDown
        aria-hidden="true"
        className="text-mist pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2"
      />
    </label>
  );
}
