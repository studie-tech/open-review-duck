"use client";

import { useState } from "react";
import { toast } from "sonner";
import { useWorkspaceAdministrator } from "~/components/workspace-access";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { api } from "~/trpc/react";
import { AccessTokens, CodeToCopy } from "./access-tokens";
import type { ImportedRepository } from "./provider-common";

/** What each provider's CI calls the newest commit of a pull request. */
const headCommit = {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions fills this in
  github: "${{ github.event.pull_request.head.sha }}",
  gitlab: "$CI_COMMIT_SHA",
  azure_devops: "$(System.PullRequest.SourceCommitId)",
  bitbucket: "$BITBUCKET_COMMIT",
} as const;

/** Manages the tokens a repository's CI uploads its scan results with. */
export function ScanSettings({
  repository,
}: {
  repository: Pick<ImportedRepository, "id" | "provider">;
}) {
  const administrator = useWorkspaceAdministrator();
  const [created, setCreated] = useState<{ id: string; token: string }>();
  const utils = api.useUtils();
  const input = { repositoryId: repository.id };
  const tokens = api.scan.tokens.useQuery(input, { enabled: administrator });
  /** Rereads the list once it changed. */
  const refresh = () => utils.scan.tokens.invalidate(input);
  const create = api.scan.createToken.useMutation({
    onSuccess: async (created) => {
      setCreated(created);
      await refresh();
    },
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  const revoke = api.scan.revokeToken.useMutation({
    onSuccess: async (_revoked, { id }) => {
      setCreated((shown) => (shown?.id === id ? undefined : shown));
      await refresh();
    },
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  if (!tokens.data) return null;
  const command = [
    "curl --fail --silent --show-error \\",
    '  -H "Authorization: Bearer $REVIEWDUCK_TOKEN" \\',
    "  --data-binary @results.sarif \\",
    `  "${window.location.origin}/api/sarif?commit=${headCommit[repository.provider]}"`,
  ].join("\n");
  return (
    <section className="bg-surface/70 rounded-2xl border border-line p-5">
      <h3 className="text-sm font-medium">Results from your CI</h3>
      <p className="text-mist mt-1 mb-3 text-xs leading-5">
        Shows what your linters and scanners say about the changed code while
        you review it.
        {repository.provider === "github" &&
          " Annotations of GitHub checks appear on their own."}
      </p>
      <CodeToCopy code={command} label="Copy the upload command">
        <p className="text-mist text-xs leading-5">
          Any tool that writes SARIF can upload its results:
        </p>
      </CodeToCopy>
      <AccessTokens
        kind="upload token"
        hint="Save this as the secret REVIEWDUCK_TOKEN in your CI."
        placeholder="Such as GitHub Actions"
        tokens={tokens.data}
        created={created?.token}
        creating={create.isPending}
        revoking={revoke.isPending}
        onCreate={(label, done) =>
          create.mutate({ ...input, label }, { onSuccess: done })
        }
        onRevoke={(id) => revoke.mutate({ ...input, id })}
      />
    </section>
  );
}
