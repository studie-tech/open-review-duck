"use client";

import { Check, Copy, Trash2 } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { useWorkspaceAdministrator } from "~/components/workspace-access";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { api } from "~/trpc/react";
import type { ImportedRepository } from "./provider-common";

const fieldClassName =
  "bg-surface text-cloud focus:border-lime/50 focus-visible:ring-2 focus-visible:ring-lime/40 h-10 w-full min-w-0 rounded-xl border border-line px-3 text-sm outline-none transition disabled:opacity-60";

/** What each provider's CI calls the newest commit of a pull request. */
const headCommit = {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions fills this in
  github: "${{ github.event.pull_request.head.sha }}",
  gitlab: "$CI_COMMIT_SHA",
  azure_devops: "$(System.PullRequest.SourceCommitId)",
} as const;

const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** Copies a text, or asks for a manual copy where that is not allowed. */
function CopyButton({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  /** Puts the text on the clipboard. */
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      toast.error("Select the text and copy it by hand");
    }
  }
  return (
    <Button
      size="sm"
      variant="secondary"
      className="shrink-0"
      aria-label={label}
      onClick={copy}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}

/** Manages the tokens a repository's CI uploads its scan results with. */
export function ScanSettings({
  repository,
}: {
  repository: Pick<ImportedRepository, "id" | "provider">;
}) {
  const administrator = useWorkspaceAdministrator();
  const labelId = useId();
  const [label, setLabel] = useState("");
  const [token, setToken] = useState<string>();
  const utils = api.useUtils();
  const input = { repositoryId: repository.id };
  const tokens = api.scan.tokens.useQuery(input, { enabled: administrator });
  /** Rereads the list once it changed. */
  const refresh = () => utils.scan.tokens.invalidate(input);
  const create = api.scan.createToken.useMutation({
    onSuccess: async (created) => {
      setToken(created.token);
      setLabel("");
      await refresh();
    },
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  const revoke = api.scan.revokeToken.useMutation({
    onSuccess: refresh,
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  if (!tokens.data) return null;
  const command = [
    "curl --fail --silent --show-error \\",
    '  -H "Authorization: Bearer $REVIEWDUCK_TOKEN" \\',
    "  --data-binary @results.sarif \\",
    `  "${window.location.origin}/api/sarif?commit=${headCommit[repository.provider]}"`,
  ].join("\n");
  /** Creates a token under the name that was typed. */
  function submit(event: FormEvent) {
    event.preventDefault();
    create.mutate({ ...input, label });
  }
  return (
    <section className="bg-surface/70 rounded-2xl border border-line p-5">
      <h3 className="text-sm font-medium">Results from your CI</h3>
      <p className="text-mist mt-1 text-xs leading-5">
        Shows what your linters and scanners say about the changed code while
        you review it.{" "}
        {repository.provider === "github" &&
          "Annotations of GitHub checks appear on their own. "}
        Any tool that writes SARIF can upload its results:
      </p>
      <div className="bg-surface-subtle mt-3 rounded-xl border border-line p-3">
        <pre className="text-cloud font-mono text-[11px] leading-5 break-all whitespace-pre-wrap">
          {command}
        </pre>
        <div className="mt-2 flex justify-end">
          <CopyButton label="Copy the upload command" text={command} />
        </div>
      </div>
      {tokens.data.length > 0 && (
        <ul
          aria-label="Upload tokens"
          className="mt-4 divide-y divide-line border-y border-line"
        >
          {tokens.data.map((known) => (
            <li key={known.id} className="flex items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="text-sm break-words">{known.label}</p>
                <p className="text-mist text-xs leading-5">
                  {known.lastUsedAt
                    ? `Last used ${dates.format(known.lastUsedAt)}`
                    : `Created ${dates.format(known.createdAt)}, not used yet`}
                </p>
              </div>
              <Button
                size="icon"
                variant="ghost"
                className="size-8 shrink-0"
                aria-label={`Revoke ${known.label}`}
                title="Revoke"
                disabled={revoke.isPending}
                onClick={() => revoke.mutate({ ...input, id: known.id })}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {token && (
        <div className="mt-4">
          <p className="text-xs leading-5">
            Save this as the secret REVIEWDUCK_TOKEN in your CI. It is not shown
            again.
          </p>
          <div className="mt-2 flex items-center gap-2">
            <input
              readOnly
              aria-label="New upload token"
              value={token}
              onFocus={(event) => event.target.select()}
              className={`${fieldClassName} font-mono text-xs`}
            />
            <CopyButton key={token} label="Copy the token" text={token} />
          </div>
        </div>
      )}
      <form className="mt-4 grid gap-2" onSubmit={submit}>
        <label htmlFor={labelId} className="text-xs font-medium">
          New upload token
        </label>
        <div className="flex items-center gap-2">
          <input
            id={labelId}
            required
            maxLength={160}
            value={label}
            placeholder="Where it is used, such as GitHub Actions"
            onChange={(event) => setLabel(event.target.value)}
            className={fieldClassName}
          />
          <Button
            type="submit"
            size="sm"
            className="h-10 shrink-0"
            loading={create.isPending}
            disabled={!label.trim()}
          >
            Create
          </Button>
        </div>
      </form>
    </section>
  );
}
