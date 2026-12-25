"use client";

import { Pencil, Plus, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { useWorkspaceAdministrator } from "~/components/workspace-access";
import {
  REVIEW_CHECK_INSTRUCTIONS_LENGTH,
  REVIEW_CHECK_LIMIT,
  REVIEW_CHECK_NAME_LENGTH,
} from "~/lib/review-check";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { api, type RouterOutputs } from "~/trpc/react";

type ReviewCheck = RouterOutputs["check"]["list"][number];

const fieldClassName =
  "bg-surface text-cloud focus:border-lime/50 focus-visible:ring-2 focus-visible:ring-lime/40 w-full rounded-xl border border-line px-3 text-sm outline-none transition disabled:opacity-60";

/** Asks for the name and the instructions of one check. */
function CheckForm({
  check,
  onCancel,
  onSave,
  pending,
}: {
  check?: ReviewCheck;
  onCancel: () => void;
  onSave: (content: { name: string; instructions: string }) => void;
  pending: boolean;
}) {
  const id = useId();
  const [name, setName] = useState(check?.name ?? "");
  const [instructions, setInstructions] = useState(check?.instructions ?? "");
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSave({ name, instructions });
      }}
    >
      <fieldset disabled={pending} className="grid gap-3 px-5 py-4">
        <div className="grid gap-2">
          <label htmlFor={`${id}-name`} className="text-xs font-medium">
            Name
          </label>
          <input
            id={`${id}-name`}
            // The form opens because someone asked for it.
            // biome-ignore lint/a11y/noAutofocus: focus follows the button that opened the form
            autoFocus
            required
            value={name}
            maxLength={REVIEW_CHECK_NAME_LENGTH}
            placeholder="Changelog"
            onChange={(event) => setName(event.target.value)}
            className={`${fieldClassName} h-10`}
          />
        </div>
        <div className="grid gap-2">
          <label htmlFor={`${id}-instructions`} className="text-xs font-medium">
            What a pull request has to meet
          </label>
          <textarea
            id={`${id}-instructions`}
            required
            rows={4}
            value={instructions}
            maxLength={REVIEW_CHECK_INSTRUCTIONS_LENGTH}
            placeholder="A change that users notice has an entry in CHANGELOG.md. Refactoring, tests and tooling need none."
            onChange={(event) => setInstructions(event.target.value)}
            className={`${fieldClassName} resize-y py-2.5 leading-5`}
          />
          <p className="text-mist text-xs leading-5">
            The review sees the title, the description and the diff. Say when
            the check does not apply.
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            type="submit"
            size="sm"
            loading={pending}
            disabled={!name.trim() || !instructions.trim()}
          >
            {check ? "Save check" : "Add check"}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </fieldset>
    </form>
  );
}

/** Lists what AI reviews hold a repository's pull requests against. */
export function ReviewCheckSettings({
  repositoryId,
}: {
  repositoryId: string;
}) {
  const administrator = useWorkspaceAdministrator();
  const utils = api.useUtils();
  /** The check being edited; "new" while one is added. */
  const [editing, setEditing] = useState<string>();
  const checks = api.check.list.useQuery({ repositoryId });
  /** Rereads the list once it changed. */
  const refresh = () => utils.check.list.invalidate({ repositoryId });
  const save = api.check.save.useMutation({
    onSuccess: async () => {
      await refresh();
      setEditing(undefined);
    },
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  const remove = api.check.remove.useMutation({
    onSuccess: refresh,
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  if (!checks.data) {
    if (!checks.error) return null;
    return (
      <section className="bg-surface/70 flex items-center justify-between gap-3 rounded-2xl border border-line px-5 py-4">
        <div className="min-w-0">
          <h3 className="text-sm font-medium">Checks</h3>
          <p role="alert" className="text-coral mt-0.5 text-xs leading-5">
            The checks could not be loaded.
          </p>
        </div>
        <Button
          size="sm"
          variant="secondary"
          className="shrink-0"
          loading={checks.isFetching}
          onClick={() => checks.refetch()}
        >
          Try again
        </Button>
      </section>
    );
  }
  return (
    <section className="bg-surface/70 rounded-2xl border border-line">
      <div className="flex items-start justify-between gap-3 px-5 py-4">
        <div className="min-w-0">
          <h3 className="text-sm font-medium">Checks</h3>
          <p className="text-mist mt-0.5 text-xs leading-5">
            Rules of your own, in plain words. Each AI review of a pull request
            says whether it meets them.
          </p>
        </div>
        {administrator &&
          editing !== "new" &&
          checks.data.length < REVIEW_CHECK_LIMIT && (
            <Button
              size="sm"
              variant="secondary"
              className="shrink-0"
              disabled={save.isPending}
              onClick={() => setEditing("new")}
            >
              <Plus className="size-3.5" />
              Add check
            </Button>
          )}
      </div>
      {(checks.data.length > 0 || editing === "new") && (
        <ul className="divide-y divide-line border-t border-line">
          {checks.data.map((check) => (
            <li key={check.id}>
              {editing === check.id ? (
                <CheckForm
                  check={check}
                  pending={save.isPending}
                  onCancel={() => setEditing(undefined)}
                  onSave={(content) =>
                    save.mutate({ ...content, id: check.id, repositoryId })
                  }
                />
              ) : (
                <div className="flex items-start gap-3 px-5 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm break-words">{check.name}</p>
                    <p className="text-mist mt-0.5 text-xs leading-5 break-words whitespace-pre-line">
                      {check.instructions}
                    </p>
                  </div>
                  {administrator && (
                    <div className="flex shrink-0">
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-8"
                        aria-label={`Edit ${check.name}`}
                        title="Edit"
                        disabled={save.isPending}
                        onClick={() => setEditing(check.id)}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-8"
                        aria-label={`Remove ${check.name}`}
                        title="Remove"
                        disabled={remove.isPending}
                        onClick={() => remove.mutate({ id: check.id })}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </li>
          ))}
          {editing === "new" && (
            <li>
              <CheckForm
                pending={save.isPending}
                onCancel={() => setEditing(undefined)}
                onSave={(content) => save.mutate({ ...content, repositoryId })}
              />
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
