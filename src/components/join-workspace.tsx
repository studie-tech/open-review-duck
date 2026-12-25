"use client";

import { Link2Off, UsersRound } from "lucide-react";
import Link from "next/link";
import { BrandMark } from "~/components/brand-mark";
import { Button } from "~/components/ui/button";
import { countLabel } from "~/lib/plural";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { workspaceRoles } from "~/lib/workspace-roles";
import { api, type RouterOutputs } from "~/trpc/react";

/** Lets someone who followed an invitation link join its workspace. */
export function JoinWorkspace({
  invitation,
  token,
}: {
  invitation: RouterOutputs["team"]["invitation"];
  token: string;
}) {
  const accept = api.team.accept.useMutation({
    // A full load drops everything cached for the previous workspace.
    onSuccess: () => window.location.assign("/pullrequests"),
  });
  return (
    <main className="bg-ink grid min-h-dvh place-items-center px-5 py-10">
      <div className="bg-surface/70 w-full max-w-md rounded-3xl border border-line p-6 text-center sm:p-8">
        <BrandMark className="mx-auto size-12" />
        {invitation ? (
          <>
            <h1 className="font-editorial mt-5 text-3xl font-medium tracking-[-.03em] break-words">
              {invitation.alreadyMember
                ? invitation.workspaceName
                : `Join ${invitation.workspaceName}`}
            </h1>
            <p className="text-mist mt-3 text-sm leading-6">
              {invitation.alreadyMember
                ? "You already belong to this workspace."
                : `${invitation.invitedBy ?? "A teammate"} invited you as ${invitation.role === "admin" ? "an admin" : "a member"}. ${workspaceRoles[invitation.role].description}`}
            </p>
            <p className="text-mist mt-4 inline-flex items-center gap-2 text-xs">
              <UsersRound className="size-4" aria-hidden="true" />
              {countLabel(invitation.members, "person", "people")} in this
              workspace
            </p>
            {accept.error && (
              <p role="alert" className="text-coral mt-4 text-sm">
                {userFacingErrorMessage(accept.error)}
              </p>
            )}
            <Button
              className="mt-6 w-full"
              loading={accept.isPending || accept.isSuccess}
              onClick={() => accept.mutate({ token })}
            >
              {invitation.alreadyMember
                ? "Open the workspace"
                : "Join the workspace"}
            </Button>
            <p className="text-fog mt-4 text-xs leading-5">
              Your own workspace stays as it is. You can switch between them at
              any time.
            </p>
          </>
        ) : (
          <>
            <h1 className="font-editorial mt-5 text-3xl font-medium tracking-[-.03em]">
              This link no longer works
            </h1>
            <p className="text-mist mt-3 text-sm leading-6">
              <Link2Off
                className="mr-1.5 inline size-4 align-[-3px]"
                aria-hidden="true"
              />
              The invitation has expired, was revoked, or was already used. Ask
              for a new link.
            </p>
            <Button asChild variant="secondary" className="mt-6 w-full">
              <Link href="/dashboard">Go to your dashboard</Link>
            </Button>
          </>
        )}
      </div>
    </main>
  );
}
