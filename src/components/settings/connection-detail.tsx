"use client";

import {
  Check,
  CircleAlert,
  ExternalLink,
  GitPullRequest,
  Loader2,
  Pencil,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { useWorkspaceAdministrator } from "~/components/workspace-access";
import { cn } from "~/lib/utils";
import { api } from "~/trpc/react";
import { CommentIdentity } from "./comment-identity";
import {
  type Connection,
  credentialLabel,
  type ImportedRepository,
  providerLabel,
} from "./provider-common";

/** Renders the console detail pane for one provider connection. */
export function ConnectionDetail({
  authorizationPending,
  canReauthorize,
  canReplaceToken,
  connection,
  importedRepositories,
  localMode,
  onAddConnection,
  onDisconnect,
  onImported,
  onReauthorize,
  onReplaceToken,
  onSelectRepository,
}: {
  authorizationPending: boolean;
  canReauthorize: boolean;
  canReplaceToken: boolean;
  connection: Connection;
  importedRepositories: ImportedRepository[];
  localMode: boolean;
  onAddConnection: () => void;
  onDisconnect: () => void;
  onImported: (repository: ImportedRepository) => void;
  onReauthorize: () => void;
  onReplaceToken: () => void;
  onSelectRepository: (repositoryId: string) => void;
}) {
  const administrator = useWorkspaceAdministrator();
  const [repositorySearch, setRepositorySearch] = useState("");
  const isGitHubApp =
    connection.provider === "github" &&
    connection.credentialKind === "github_app";
  const githubSettings = api.provider.githubInstallationSettings.useQuery(
    { connectionId: connection.id },
    {
      enabled: isGitHubApp && administrator,
      staleTime: 300_000,
      retry: false,
      refetchOnWindowFocus: false,
    },
  );
  const availableRepositories = api.provider.listAvailableRepositories.useQuery(
    { connectionId: connection.id },
    {
      staleTime: 60_000,
      retry: false,
      refetchOnWindowFocus: isGitHubApp ? "always" : false,
    },
  );
  const importRepository = api.provider.importRepository.useMutation({
    onSuccess: (repository) => {
      if (!repository) return;
      onImported({
        id: repository.id,
        externalId: repository.externalId,
        owner: repository.owner,
        name: repository.name,
        provider: connection.provider,
        connectionName: connection.displayName,
        credentialKind: connection.credentialKind,
        connectionId: repository.connectionId,
        webUrl: repository.webUrl,
        reviewIntakeMode: repository.reviewIntakeMode,
        intakeLastAttemptAt: repository.intakeLastAttemptAt,
        intakeLastReconciledAt: repository.intakeLastReconciledAt,
        intakeLastError: repository.intakeLastError,
        automaticReviews: repository.automaticReviewUserId !== null,
        automaticReviewLastError: repository.automaticReviewLastError,
        sourceRetentionDays: repository.sourceRetentionDays,
        sourceRetentionSnapshots: repository.sourceRetentionSnapshots,
      });
    },
    onError: (error) => toast.error(error.message),
  });

  /** Derives a truthful connection state from the latest provider request. */
  function connectionStatus() {
    if (connection.credentialStatus !== "active") {
      return {
        label:
          connection.credentialStatus === "suspended"
            ? "Suspended"
            : "Reconnect required",
        tone: "text-coral",
        dot: "bg-coral",
      };
    }
    if (availableRepositories.isFetching) {
      return { label: "Checking", tone: "text-cyan", dot: "bg-cyan" };
    }
    if (availableRepositories.isError) {
      const limited = availableRepositories.error.message
        .toLowerCase()
        .includes("rate limit");
      return {
        label: limited ? "Rate limited" : "Needs attention",
        tone: "text-coral",
        dot: "bg-coral",
      };
    }
    if (availableRepositories.data) {
      return { label: "Ready", tone: "text-success", dot: "bg-success" };
    }
    return { label: "Saved", tone: "text-mist", dot: "bg-fog" };
  }

  const status = connectionStatus();
  const connectionError =
    connection.credentialStatus !== "active"
      ? `${connection.displayName}'s authorization is ${connection.credentialStatus}. Reconnect it to restore access.`
      : availableRepositories.isError
        ? availableRepositories.error.message
        : undefined;
  const normalizedRepositorySearch = repositorySearch.trim().toLowerCase();
  const filteredRepositories = availableRepositories.data?.filter(
    (repository) =>
      `${repository.owner}/${repository.name}`
        .toLowerCase()
        .includes(normalizedRepositorySearch),
  );

  return (
    <div className="@container flex min-w-0 flex-col gap-5">
      <div className="flex flex-col gap-4 @xl:flex-row @xl:items-start @xl:justify-between">
        <div className="min-w-0">
          <p className="text-mist flex flex-wrap items-center gap-2 text-xs">
            {providerLabel(connection.provider)}
            <span className="border-line bg-surface-subtle text-mist rounded-full border px-2 py-0.5 text-[10px] font-medium uppercase">
              {credentialLabel(connection.credentialKind)}
            </span>
            <span className={cn("flex items-center gap-1.5", status.tone)}>
              <span className={cn("size-1.5 rounded-full", status.dot)} />
              {status.label}
            </span>
          </p>
          <h2 className="mt-2 text-2xl font-medium tracking-[-.02em] wrap-anywhere">
            {connection.displayName}
          </h2>
          <p className="text-mist mt-1 text-xs">
            {importedRepositories.length === 0
              ? "No repositories from this connection yet."
              : `${importedRepositories.length} ${
                  importedRepositories.length === 1
                    ? "repository"
                    : "repositories"
                } in this workspace.`}
          </p>
        </div>
        {administrator && (
          <div className="flex flex-wrap items-center gap-2 @xl:shrink-0">
            {canReauthorize && (
              <Button
                size="sm"
                variant="secondary"
                disabled={authorizationPending}
                onClick={onReauthorize}
              >
                {authorizationPending ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="size-3.5" />
                )}
                Reconnect
              </Button>
            )}
            {canReplaceToken && (
              <Button size="sm" variant="secondary" onClick={onReplaceToken}>
                <Pencil className="size-3.5" /> Replace token
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={onDisconnect}
              className="hover:bg-red-400/10 hover:text-red-700 dark:hover:text-red-200"
            >
              <Trash2 className="size-3.5" /> Disconnect
            </Button>
          </div>
        )}{" "}
      </div>

      <CommentIdentity connectionId={connection.id} localMode={localMode} />

      {connectionError && (
        <div
          role="alert"
          className="border-coral/25 bg-coral/[.055] flex flex-col items-start gap-3 rounded-2xl border px-4 py-3 @lg:flex-row @lg:items-center"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <CircleAlert className="text-coral mt-0.5 size-4 shrink-0" />
            <div>
              <p className="text-cloud text-xs font-medium">
                Connection check failed
              </p>
              <p className="text-mist mt-1 text-[11px] leading-5">
                {connectionError}
              </p>
            </div>
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={availableRepositories.isFetching}
            onClick={() => void availableRepositories.refetch()}
          >
            <RefreshCw
              className={cn(
                "size-3.5",
                availableRepositories.isFetching && "animate-spin",
              )}
            />
            Retry
          </Button>
        </div>
      )}

      <section className="bg-surface/70 rounded-2xl border border-line">
        <div className="flex flex-col gap-3 border-b border-line px-5 py-4 @2xl:flex-row @2xl:items-center @2xl:justify-between">
          <div className="min-w-0">
            <h3 className="text-sm font-medium">
              {administrator ? "Add repositories" : "Repositories"}
            </h3>
            <p className="text-mist mt-0.5 text-xs">
              {administrator
                ? "Add only repositories that should be available in this workspace."
                : "An administrator adds the repositories this workspace reviews."}
              {availableRepositories.data &&
                ` ${availableRepositories.data.length} available from this connection.`}
            </p>
          </div>
          <div className="flex min-w-0 items-center gap-2 @2xl:shrink-0">
            <Button
              size="sm"
              variant="ghost"
              aria-label="Refresh repositories"
              disabled={availableRepositories.isFetching}
              onClick={() => void availableRepositories.refetch()}
            >
              <RefreshCw
                className={cn(
                  "size-3.5",
                  availableRepositories.isFetching && "animate-spin",
                )}
              />
              Refresh
            </Button>
            <input
              type="search"
              value={repositorySearch}
              onChange={(event) => setRepositorySearch(event.target.value)}
              placeholder="Filter repositories"
              aria-label="Filter repositories"
              className="bg-surface text-cloud focus:border-lime/50 focus-visible:ring-2 focus-visible:ring-lime/40 h-9 min-w-0 w-full rounded-lg border border-line px-3 text-xs outline-none @2xl:w-52"
            />
          </div>
        </div>
        {isGitHubApp && administrator && (
          <div className="flex flex-col items-start gap-3 border-b border-line px-5 py-4 @xl:flex-row @xl:items-center @xl:justify-between">
            <div>
              <p className="text-sm font-medium">Missing a repository?</p>
              <p className="text-mist mt-1 max-w-prose text-xs leading-5">
                Select more repositories or review permissions in GitHub. Save
                your changes, then return here to add repositories to this
                workspace.
              </p>
              {githubSettings.isError && (
                <p role="alert" className="text-coral mt-1 text-xs">
                  Could not load GitHub access settings. Try again.
                </p>
              )}
            </div>
            {githubSettings.data ? (
              <Button asChild size="sm" variant="secondary">
                <a
                  href={githubSettings.data.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Manage GitHub access
                  <ExternalLink className="size-3.5" />
                  <span className="sr-only">(opens in a new tab)</span>
                </a>
              </Button>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                disabled={githubSettings.isFetching}
                onClick={() => void githubSettings.refetch()}
              >
                {githubSettings.isFetching && (
                  <Loader2 className="size-3.5 animate-spin" />
                )}
                {githubSettings.isError
                  ? "Retry GitHub access settings"
                  : "Manage GitHub access"}
              </Button>
            )}
          </div>
        )}
        <div className="p-3">
          {localMode && connection.provider === "github" && (
            <div className="border-cyan/15 bg-cyan/[.025] text-mist mb-2 flex flex-col gap-2 rounded-xl border px-3 py-2.5 text-[11px] leading-4 @xl:flex-row @xl:items-center @xl:justify-between">
              <p>
                Fine-grained tokens expose private repositories for one resource
                owner. Add another connection for each additional user or
                organization.
              </p>
              <button
                type="button"
                onClick={onAddConnection}
                className="text-cyan hover:text-cloud shrink-0 text-left font-medium transition"
              >
                Add GitHub token
              </button>
            </div>
          )}
          <div className="space-y-2">
            {availableRepositories.isLoading && (
              <Loader2 className="text-lime m-4 size-4 animate-spin" />
            )}
            {filteredRepositories?.map((repository) => {
              const imported = importedRepositories.find(
                (item) => item.externalId === repository.externalId,
              );
              return (
                <div
                  key={repository.externalId}
                  className="bg-surface-subtle flex items-center gap-3 rounded-xl border border-line px-4 py-2.5"
                >
                  <GitPullRequest className="text-fog size-4 shrink-0" />
                  <span className="min-w-0 flex-1 text-sm wrap-anywhere">
                    {repository.owner}/{repository.name}
                  </span>
                  {imported ? (
                    <button
                      type="button"
                      onClick={() => onSelectRepository(imported.id)}
                      aria-label={`Open ${repository.owner}/${repository.name}`}
                      className="text-success hover:text-cloud flex shrink-0 items-center gap-1.5 text-xs transition"
                    >
                      <Check className="size-3.5" /> Added
                    </button>
                  ) : administrator ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      className="shrink-0"
                      aria-label={`Add ${repository.owner}/${repository.name}`}
                      disabled={importRepository.isPending}
                      onClick={() =>
                        importRepository.mutate({
                          connectionId: connection.id,
                          externalId: repository.externalId,
                        })
                      }
                    >
                      {importRepository.isPending &&
                        importRepository.variables?.externalId ===
                          repository.externalId && (
                          <Loader2 className="size-3.5 animate-spin" />
                        )}
                      Add
                    </Button>
                  ) : (
                    <span className="text-fog text-xs">Not added</span>
                  )}
                </div>
              );
            })}
            {!availableRepositories.isLoading &&
              !availableRepositories.isError &&
              filteredRepositories?.length === 0 && (
                <div className="border-line bg-surface-subtle text-mist rounded-xl border px-4 py-5 text-center text-xs">
                  {normalizedRepositorySearch
                    ? "No accessible repositories match your search."
                    : "This connection does not currently expose any repositories."}
                </div>
              )}
          </div>
        </div>
      </section>
    </div>
  );
}
