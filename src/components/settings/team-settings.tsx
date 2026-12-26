"use client";

import { Check, Copy, Link2, LogOut, UserMinus } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { toast } from "sonner";
import { PageContainer } from "~/components/page-container";
import { PageHeader } from "~/components/page-header";
import { Button } from "~/components/ui/button";
import { ConfirmationDialog } from "~/components/ui/confirmation-dialog";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { cn } from "~/lib/utils";
import {
  INVITABLE_ROLES,
  type InvitableRole,
  workspaceRoles,
} from "~/lib/workspace-roles";
import { api, type RouterOutputs } from "~/trpc/react";

type Team = RouterOutputs["team"]["current"];
type Member = Team["members"][number];

const fieldClassName =
  "bg-surface text-cloud focus:border-lime/50 focus-visible:ring-2 focus-visible:ring-lime/40 h-10 rounded-xl border border-line px-3 text-sm outline-none transition disabled:opacity-60";
const cardClassName = "bg-surface/70 rounded-3xl border border-line p-5 sm:p-6";

/** Shows a failed change without losing what the page displays. */
function reportFailure(error: unknown) {
  toast.error(userFacingErrorMessage(error));
}

/** Names a member by what they are known by, down to a neutral fallback. */
function memberName({ displayName, email }: Member) {
  return displayName ?? email ?? "Reviewer";
}

/** Manages who works in the current workspace. */
export function TeamSettings({ initialTeam }: { initialTeam: Team }) {
  const utils = api.useUtils();
  const query = api.team.current.useQuery(undefined, {
    initialData: initialTeam,
  });
  const team = query.data;
  /** Rereads the team after any change to it. */
  const refresh = () => utils.team.current.invalidate();
  return (
    <PageContainer className="@container/team">
      <PageHeader
        title="Team"
        about={
          <p>
            {team.administrator
              ? "Invite people to this workspace, choose what each of them may change, and rename the workspace."
              : "See who works in this workspace, and leave it if you no longer need it. Its administrators invite and remove people."}
          </p>
        }
      />
      <div
        className={cn(
          "grid grid-cols-1 items-start gap-5",
          team.administrator &&
            "@min-[60rem]/team:grid-cols-[minmax(0,3fr)_minmax(20rem,2fr)]",
        )}
      >
        <MemberList team={team} onChanged={refresh} />
        {team.administrator && (
          <div className="grid grid-cols-1 gap-5">
            <Invitations team={team} onChanged={refresh} />
            <WorkspaceName name={team.name} onChanged={refresh} />
          </div>
        )}
      </div>
    </PageContainer>
  );
}

/** Lists the members with the controls the viewer may use on each. */
function MemberList({
  onChanged,
  team,
}: {
  onChanged: () => Promise<unknown>;
  team: Team;
}) {
  const [leaving, setLeaving] = useState<Member>();
  const changeRole = api.team.changeRole.useMutation({
    onSuccess: onChanged,
    onError: reportFailure,
  });
  const remove = api.team.remove.useMutation({
    onSuccess: async (_result, { userId }) => {
      if (userId === team.viewerId) {
        // A full load drops everything cached for the workspace that was left.
        window.location.assign("/dashboard");
        return;
      }
      await onChanged();
      setLeaving(undefined);
    },
    onError: reportFailure,
  });
  const leavingSelf = leaving?.userId === team.viewerId;
  return (
    <section aria-labelledby="team-members" className={cardClassName}>
      <h2 id="team-members" className="text-lg font-semibold break-words">
        {team.name}
      </h2>
      <p className="text-mist mt-1 max-w-2xl text-sm leading-6">
        Everyone here shares this workspace's connections, repositories, and AI
        settings. Automatic AI reviews are shared too. Sign-offs, the AI reviews
        you start, and AI usage stay personal.
      </p>
      <ul className="mt-4 divide-y divide-line">
        {team.members.map((member) => {
          const self = member.userId === team.viewerId;
          const manageable = team.administrator && member.role !== "owner";
          return (
            <li
              key={member.userId}
              className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3"
            >
              <Avatar member={member} />
              <div className="min-w-0 flex-1 basis-40">
                <p className="text-sm font-medium break-words">
                  {memberName(member)}
                  {self && <span className="text-mist"> (you)</span>}
                </p>
                {member.email && member.displayName && (
                  <p className="text-mist text-xs break-all">{member.email}</p>
                )}
              </div>
              <div className="ml-12 flex items-center gap-1 sm:ml-0">
                {manageable && !self ? (
                  <select
                    aria-label={`Role of ${memberName(member)}`}
                    value={member.role}
                    disabled={changeRole.isPending}
                    onChange={(event) =>
                      changeRole.mutate({
                        userId: member.userId,
                        role: event.target.value as InvitableRole,
                      })
                    }
                    className={fieldClassName}
                  >
                    {INVITABLE_ROLES.map((role) => (
                      <option key={role} value={role}>
                        {workspaceRoles[role].label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="text-mist text-sm sm:px-3">
                    {workspaceRoles[member.role].label}
                  </span>
                )}
                {member.role !== "owner" && (manageable || self) && (
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={
                      self
                        ? "Leave the workspace"
                        : `Remove ${memberName(member)}`
                    }
                    title={self ? "Leave" : "Remove"}
                    onClick={() => setLeaving(member)}
                  >
                    {self ? (
                      <LogOut className="size-4" />
                    ) : (
                      <UserMinus className="size-4" />
                    )}
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {leaving && (
        <ConfirmationDialog
          title={
            leavingSelf
              ? `Leave ${team.name}?`
              : `Remove ${memberName(leaving)}?`
          }
          description={
            leavingSelf
              ? "You lose access to its repositories and pull requests, and your provider accounts are disconnected from it. What you reviewed stays."
              : "They lose access to this workspace at once, and their provider accounts are disconnected from it. What they reviewed stays."
          }
          confirmLabel={leavingSelf ? "Leave" : "Remove"}
          confirmVariant="danger"
          pending={remove.isPending}
          onCancel={() => setLeaving(undefined)}
          onConfirm={() => remove.mutate({ userId: leaving.userId })}
        />
      )}
    </section>
  );
}

/** Shows a member's picture, or their initial without one. */
function Avatar({ member }: { member: Member }) {
  return member.imageUrl ? (
    // biome-ignore lint/performance/noImgElement: account pictures come from the sign-in service, already sized.
    <img
      src={member.imageUrl}
      alt=""
      referrerPolicy="no-referrer"
      className="size-9 shrink-0 rounded-full"
    />
  ) : (
    <span
      aria-hidden="true"
      className="bg-lime/10 text-lime grid size-9 shrink-0 place-items-center rounded-full text-sm font-semibold uppercase"
    >
      {memberName(member).slice(0, 1)}
    </span>
  );
}

/** Creates invitation links and lists the ones still open. */
function Invitations({
  onChanged,
  team,
}: {
  onChanged: () => Promise<unknown>;
  team: Team;
}) {
  const [role, setRole] = useState<InvitableRole>("member");
  const [url, setUrl] = useState<string>();
  const [copied, setCopied] = useState(false);
  const invite = api.team.invite.useMutation({
    onSuccess: ({ token }) => {
      setUrl(new URL(`/join/${token}`, window.location.origin).href);
      setCopied(false);
      return onChanged();
    },
    onError: reportFailure,
  });
  const revoke = api.team.revokeInvitation.useMutation({
    onSuccess: () => {
      setUrl(undefined);
      return onChanged();
    },
    onError: reportFailure,
  });

  /** Copies the link, or asks for a manual copy where that is not allowed. */
  async function copy() {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      toast.error("Select the link and copy it by hand");
    }
  }

  return (
    <section aria-labelledby="team-invite" className={cardClassName}>
      <h2 id="team-invite" className="text-lg font-semibold">
        Invite someone
      </h2>
      <p className="text-mist mt-1 text-sm leading-6">
        Each link lets one person join and works for seven days.
      </p>
      <fieldset className="mt-4 grid gap-2">
        <legend className="sr-only">Role</legend>
        {INVITABLE_ROLES.map((option) => (
          <label
            key={option}
            className="has-checked:border-lime/40 has-checked:bg-lime/[.045] has-focus-visible:ring-lime/55 has-focus-visible:ring-2 flex cursor-pointer items-start gap-3 rounded-xl border border-line px-3 py-2.5 transition"
          >
            <input
              type="radio"
              name="invite-role"
              checked={role === option}
              onChange={() => setRole(option)}
              className="accent-lime mt-1"
            />
            <span>
              <span className="block text-sm font-medium">
                {workspaceRoles[option].label}
              </span>
              <span className="text-mist block text-xs leading-5">
                {workspaceRoles[option].description}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <Button
        className="mt-4"
        variant={url ? "secondary" : "primary"}
        loading={invite.isPending}
        onClick={() => invite.mutate({ role })}
      >
        {!invite.isPending && <Link2 className="size-4" />}
        {url ? "Create another link" : "Create a link"}
      </Button>
      {url && (
        <div className="mt-4">
          <div className="flex gap-2">
            <input
              aria-label="Invitation link"
              readOnly
              value={url}
              onFocus={(event) => event.target.select()}
              className={`${fieldClassName} min-w-0 flex-1 font-mono text-xs`}
            />
            <Button size="sm" className="h-10" onClick={copy}>
              {copied ? (
                <Check className="size-4" />
              ) : (
                <Copy className="size-4" />
              )}
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <p className="text-mist mt-2 text-xs leading-5">
            Send it to the person yourself. It is not shown again.
          </p>
        </div>
      )}
      {team.invitations.length > 0 && (
        <>
          <h3 className="mt-6 text-xs font-medium">Open invitations</h3>
          <ul className="mt-1 divide-y divide-line">
            {team.invitations.map((invitation) => (
              <li
                key={invitation.id}
                className="flex items-center justify-between gap-3 py-2 text-sm"
              >
                <span className="min-w-0">
                  {workspaceRoles[invitation.role].label}
                  <span className="text-mist" suppressHydrationWarning>
                    {" "}
                    · until{" "}
                    {invitation.expiresAt.toLocaleDateString("en-US", {
                      month: "short",
                      day: "numeric",
                    })}
                  </span>
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={revoke.isPending}
                  onClick={() => revoke.mutate({ invitationId: invitation.id })}
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** Renames the workspace. */
function WorkspaceName({
  name,
  onChanged,
}: {
  name: string;
  onChanged: () => Promise<unknown>;
}) {
  const id = useId();
  const [draft, setDraft] = useState(name);
  const rename = api.team.rename.useMutation({
    onSuccess: async () => {
      await onChanged();
      toast.success("Workspace renamed");
    },
    onError: reportFailure,
  });
  const changed = draft.trim() !== "" && draft.trim() !== name;

  /** Saves the new name. */
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (changed) rename.mutate({ name: draft });
  }
  return (
    <form onSubmit={submit} className={cardClassName}>
      <label htmlFor={id} className="text-lg font-semibold">
        Workspace name
      </label>
      <div className="mt-3 flex gap-2">
        <input
          id={id}
          value={draft}
          maxLength={120}
          onChange={(event) => setDraft(event.target.value)}
          className={`${fieldClassName} min-w-0 flex-1`}
        />
        <Button
          type="submit"
          size="sm"
          className="h-10"
          variant="secondary"
          disabled={!changed}
          loading={rename.isPending}
        >
          Rename
        </Button>
      </div>
    </form>
  );
}
