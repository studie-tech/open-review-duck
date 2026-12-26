"use client";

import {
  ArrowLeft,
  ArrowRight,
  Download,
  Loader2,
  PlugZap,
  ShieldCheck,
  Trash2,
  Users,
  WandSparkles,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { PageContainer } from "~/components/page-container";
import { PageHeader } from "~/components/page-header";
import { ConnectionDetail } from "~/components/settings/connection-detail";
import {
  type Connection,
  type ImportedRepository,
  type IntakeMode,
  type Provider,
  providers,
  type SettingsSelection,
} from "~/components/settings/provider-common";
import {
  ConnectionFormDialog,
  type ConnectionFormMode,
} from "~/components/settings/provider-connection-form";
import { ProviderRail } from "~/components/settings/provider-rail";
import {
  type RetentionLimits,
  useRepositoryExport,
} from "~/components/settings/repository-data";
import { RepositoryDetail } from "~/components/settings/repository-detail";
import { Button } from "~/components/ui/button";
import { ConfirmationDialog } from "~/components/ui/confirmation-dialog";
import { useWorkspaceAdministrator } from "~/components/workspace-access";
import {
  hasHostedAuthorization,
  startHostedProviderAuthorization,
} from "~/lib/hosted-provider-authorization";
import {
  supportsManagedReauthorization,
  supportsTokenReplacement,
} from "~/lib/provider-credential-recovery";
import { safeImportReturnPath } from "~/lib/pull-request-link";
import { cn } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";

const intakeOutcomeLabel = {
  new: "New review",
  prepared: "Already prepared",
  removed: "Stays removed",
} as const;

/** Orders repositories the way the server lists them: by owner, then name. */
function byRepositoryName(left: ImportedRepository, right: ImportedRepository) {
  return (
    left.owner.localeCompare(right.owner) || left.name.localeCompare(right.name)
  );
}

/** Explains what removing a repository deletes and offers an export first. */
function RemoveRepositoryDescription({
  repository,
}: {
  repository: ImportedRepository;
}) {
  const exporter = useRepositoryExport(repository);
  return (
    <>
      <p>
        Prepared reviews, review history, and stored snapshots for this
        repository will be deleted from ReviewDuck. The repository itself is not
        affected on the provider, and you can add it again later.
      </p>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        className="mt-3"
        disabled={exporter.pending}
        onClick={() => void exporter.exportData()}
      >
        {exporter.pending ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : (
          <Download className="size-3.5" />
        )}
        Export review data first
      </Button>
    </>
  );
}

/** Renders the provider settings console. */
export function ProviderSettings({
  initialConnections,
  initialRepositories,
  localMode,
  retentionLimits,
}: {
  initialConnections: Connection[];
  initialRepositories: ImportedRepository[];
  localMode: boolean;
  retentionLimits: RetentionLimits;
}) {
  const administrator = useWorkspaceAdministrator();
  const router = useRouter();
  const utils = api.useUtils();
  const [connections, setConnections] = useState(initialConnections);
  const [repositories, setRepositories] = useState(initialRepositories);
  const [selection, setSelection] = useState<SettingsSelection | undefined>(
    initialConnections[0]
      ? { kind: "connection", id: initialConnections[0].id }
      : undefined,
  );
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [railSearch, setRailSearch] = useState("");
  const [formMode, setFormMode] = useState<ConnectionFormMode>();
  const [authorizationPending, setAuthorizationPending] = useState(false);
  const [connectionToDisconnect, setConnectionToDisconnect] =
    useState<Connection>();
  const [repositoryToRemove, setRepositoryToRemove] =
    useState<ImportedRepository>();
  const [pendingIntake, setPendingIntake] = useState<{
    repositoryId: string;
    mode: IntakeMode;
  }>();
  const [deepLinkApplied, setDeepLinkApplied] = useState(false);
  const [returnTo, setReturnTo] = useState<string>();

  const selectedConnection =
    selection?.kind === "connection"
      ? connections.find(({ id }) => id === selection.id)
      : undefined;
  const selectedRepository =
    selection?.kind === "repository"
      ? repositories.find(({ id }) => id === selection.id)
      : undefined;
  const pendingIntakeRepository = pendingIntake
    ? repositories.find(({ id }) => id === pendingIntake.repositoryId)
    : undefined;

  useEffect(() => {
    if (selection && !selectedConnection && !selectedRepository) {
      setSelection(
        connections[0]
          ? { kind: "connection", id: connections[0].id }
          : undefined,
      );
    }
  }, [selection, selectedConnection, selectedRepository, connections]);

  useEffect(() => {
    setReturnTo(
      safeImportReturnPath(
        new URLSearchParams(window.location.search).get("returnTo"),
      ),
    );
  }, []);

  useEffect(() => {
    if (deepLinkApplied) return;
    const params = new URLSearchParams(window.location.search);
    const connectionId = params.get("connection");
    if (!connectionId) {
      setDeepLinkApplied(true);
      return;
    }
    const focused = connections.find(({ id }) => id === connectionId);
    if (!focused) return;
    setSelection({ kind: "connection", id: focused.id });
    setMobileDetailOpen(true);
    if (
      params.get("repair") === "token" &&
      supportsTokenReplacement(localMode, focused.credentialKind)
    ) {
      setFormMode({ kind: "replace", connection: focused });
    }
    setDeepLinkApplied(true);
  }, [connections, deepLinkApplied, localMode]);

  const intakePreview = api.provider.previewRepositoryIntake.useQuery(
    {
      repositoryId: pendingIntake?.repositoryId ?? "",
      mode: pendingIntake?.mode ?? "manual",
    },
    {
      enabled: Boolean(
        pendingIntake &&
          pendingIntakeRepository &&
          pendingIntake.mode !== "manual" &&
          pendingIntake.mode !== pendingIntakeRepository.reviewIntakeMode,
      ),
      retry: false,
      refetchOnWindowFocus: false,
    },
  );

  /** Invalidates provider-derived state shared by settings and onboarding. */
  function invalidateProviderState() {
    return Promise.all([
      utils.provider.listConnections.invalidate(),
      utils.provider.listImportedRepositories.invalidate(),
      utils.provider.listAvailableRepositories.invalidate(),
      utils.provider.listUnimportedPullRequests.invalidate(),
      utils.provider.commentIdentity.invalidate(),
      utils.workspace.guidance.invalidate(),
    ]);
  }

  const disconnect = api.provider.disconnect.useMutation({
    onSuccess: ({ id, remoteCleanupComplete }) => {
      setConnectionToDisconnect(undefined);
      const remainingConnections = connections.filter(
        (connection) => connection.id !== id,
      );
      setConnections(remainingConnections);
      setRepositories((current) =>
        current.filter((repository) => repository.connectionId !== id),
      );
      setSelection(
        remainingConnections[0]
          ? { kind: "connection", id: remainingConnections[0].id }
          : undefined,
      );
      void Promise.all([
        invalidateProviderState(),
        utils.provider.listOpenPullRequests.invalidate(),
        utils.provider.listUnimportedPullRequests.invalidate(),
        utils.review.activeSyncs.invalidate(),
        utils.review.dashboard.invalidate(),
      ]);
      router.refresh();
      if (remoteCleanupComplete) {
        toast.success("Provider disconnected");
      } else {
        toast.warning(
          "Provider disconnected locally. The provider could not confirm every remote revocation; verify access in the provider's settings.",
        );
      }
    },
    onError: (error) => toast.error(error.message),
  });
  const removeRepository = api.provider.deleteRepositoryData.useMutation({
    onSuccess: (_result, variables) => {
      const removed = repositories.find(
        ({ id }) => id === variables.repositoryId,
      );
      setRepositoryToRemove(undefined);
      setRepositories((current) =>
        current.filter(({ id }) => id !== variables.repositoryId),
      );
      const nextConnectionId = removed?.connectionId ?? connections[0]?.id;
      setSelection(
        nextConnectionId
          ? { kind: "connection", id: nextConnectionId }
          : undefined,
      );
      void Promise.all([
        invalidateProviderState(),
        utils.provider.listOpenPullRequests.invalidate(),
        utils.provider.listUnimportedPullRequests.invalidate(),
        utils.review.activeSyncs.invalidate(),
        utils.review.dashboard.invalidate(),
      ]);
      router.refresh();
      toast.success("Repository removed");
    },
    onError: (error) => toast.error(error.message),
  });
  const reconcileIntake = api.provider.reconcileRepositoryIntake.useMutation({
    onSuccess: (result, variables) => {
      setRepositories((current) =>
        current.map((repository) =>
          repository.id === variables.repositoryId
            ? {
                ...repository,
                intakeLastReconciledAt: new Date(),
                intakeLastError: null,
              }
            : repository,
        ),
      );
      void Promise.all([
        utils.provider.listImportedRepositories.invalidate(),
        utils.provider.listOpenPullRequests.invalidate(),
        utils.provider.listUnimportedPullRequests.invalidate(),
        utils.review.activeSyncs.invalidate(),
        utils.review.dashboard.invalidate(),
      ]);
      toast.success(
        result.queued > 0
          ? result.deferred > 0
            ? `${result.queued} review${result.queued === 1 ? "" : "s"} preparing · ${result.deferred} waiting`
            : `${result.queued} review${result.queued === 1 ? "" : "s"} queued`
          : "Pull-request intake is current",
        result.deferred > 0
          ? {
              description:
                "Waiting reviews will start automatically as each analysis finishes.",
            }
          : undefined,
      );
    },
    onError: (error, variables) => {
      setRepositories((current) =>
        current.map((repository) =>
          repository.id === variables.repositoryId
            ? { ...repository, intakeLastError: error.message }
            : repository,
        ),
      );
      void utils.provider.listImportedRepositories.invalidate();
      toast.error("Could not check pull requests", {
        description: error.message,
      });
    },
  });
  const updateIntake = api.provider.updateRepositoryIntake.useMutation({
    onSuccess: (result) => {
      setPendingIntake(undefined);
      setRepositories((current) =>
        current.map((repository) =>
          repository.id === result.id
            ? {
                ...repository,
                reviewIntakeMode: result.reviewIntakeMode,
                intakeLastError: null,
              }
            : repository,
        ),
      );
      void Promise.all([
        utils.provider.listImportedRepositories.invalidate(),
        utils.provider.listUnimportedPullRequests.invalidate(),
      ]);
      toast.success("Pull-request intake updated");
      if (result.reviewIntakeMode !== "manual") {
        reconcileIntake.mutate({ repositoryId: result.id });
      }
    },
    onError: (error) =>
      toast.error("Could not update pull-request intake", {
        description: error.message,
      }),
  });

  /** Returns whether this connection can be recovered by replacing its token. */
  const canReplaceToken = (connection: Connection) =>
    supportsTokenReplacement(localMode, connection.credentialKind);

  /** Returns whether this connection can repeat its managed authorization. */
  const canReauthorize = (connection: Connection) =>
    supportsManagedReauthorization(
      localMode,
      connection.credentialKind,
      connection.provider,
    );

  /** Redirects SaaS users into a supported provider authorization flow. */
  const startHostedAuthorization = async (authorizationProvider: Provider) => {
    if (!hasHostedAuthorization(authorizationProvider)) return;
    setAuthorizationPending(true);
    try {
      await startHostedProviderAuthorization(
        authorizationProvider,
        returnTo
          ? `/settings/providers?returnTo=${encodeURIComponent(returnTo)}`
          : "/settings/providers",
      );
    } catch (cause) {
      setAuthorizationPending(false);
      toast.error(
        cause instanceof Error ? cause.message : "Authorization failed",
      );
    }
  };

  /** Focuses one rail entry and opens the detail pane on small screens. */
  function handleSelect(next: SettingsSelection) {
    setSelection(next);
    setMobileDetailOpen(true);
  }

  /** Records a verified connection and focuses it in the console. */
  function handleConnected(connection: Connection, replaced: boolean) {
    setConnections((current) =>
      current.some(({ id }) => id === connection.id)
        ? current.map((item) => (item.id === connection.id ? connection : item))
        : [...current, connection],
    );
    setSelection({ kind: "connection", id: connection.id });
    setMobileDetailOpen(true);
    setFormMode(undefined);
    void invalidateProviderState();
    router.refresh();
    toast.success(replaced ? "Provider token replaced" : "Provider connected");
  }

  /**
   * Records an imported repository while the connection stays in view, so
   * several repositories can be added in a row; the toast opens the new one.
   */
  function handleImported(repository: ImportedRepository) {
    setRepositories((current) =>
      [...current.filter(({ id }) => id !== repository.id), repository].sort(
        byRepositoryName,
      ),
    );
    void Promise.all([
      utils.provider.listImportedRepositories.invalidate(),
      utils.provider.listOpenPullRequests.invalidate(),
      utils.provider.listUnimportedPullRequests.invalidate(),
    ]);
    router.refresh();
    toast.success(`Added ${repository.owner}/${repository.name}`, {
      action: {
        label: "Open",
        onClick: () => handleSelect({ kind: "repository", id: repository.id }),
      },
    });
  }

  /** Shows a repository's new automatic-review setting at once. */
  function handleAutomaticReviewsChanged(
    repositoryId: string,
    enabled: boolean,
  ) {
    setRepositories((current) =>
      current.map((repository) =>
        repository.id === repositoryId
          ? {
              ...repository,
              automaticReviews: enabled,
              automaticReviewLastError: null,
            }
          : repository,
      ),
    );
    void utils.provider.listImportedRepositories.invalidate();
  }

  /** Records a saved retention window on the repository it belongs to. */
  function handleRetentionSaved(
    repositoryId: string,
    retention: { days: number; snapshots: number },
  ) {
    setRepositories((current) =>
      current.map((repository) =>
        repository.id === repositoryId
          ? {
              ...repository,
              sourceRetentionDays: retention.days,
              sourceRetentionSnapshots: retention.snapshots,
            }
          : repository,
      ),
    );
    void utils.provider.listImportedRepositories.invalidate();
  }

  const automaticRepositoryCount = repositories.filter(
    (repository) => repository.reviewIntakeMode !== "manual",
  ).length;

  return (
    <PageContainer className="flex flex-col gap-6 pb-6 sm:pb-8 lg:h-[calc(100dvh-4rem)] lg:min-h-0">
      <div
        className={cn(
          "shrink-0",
          mobileDetailOpen && connections.length > 0 && "hidden md:block",
        )}
      >
        <PageHeader
          title="Code providers"
          className="mb-0 sm:mb-0"
          about={
            <>
              <p>
                Connect GitHub, GitLab, Azure DevOps, or Bitbucket, and choose
                which repositories you review here.
              </p>
              <p>
                {localMode
                  ? "Access tokens are encrypted before they are stored."
                  : "You sign in at the provider. If your organization requires it, you can use an access token instead, which is stored encrypted."}
              </p>
            </>
          }
        >
          {connections.length > 0 && (
            <p className="text-mist text-xs">
              {connections.length}{" "}
              {connections.length === 1 ? "connection" : "connections"} ·{" "}
              {repositories.length}{" "}
              {repositories.length === 1 ? "repository" : "repositories"} ·{" "}
              {automaticRepositoryCount} automatic
            </p>
          )}
        </PageHeader>
        {!administrator && (
          <p className="text-mist mt-2 text-sm">
            Only this workspace's administrators can change connections and
            repositories. You can connect your own account under Provider
            identity.
          </p>
        )}
      </div>
      {/* Outside the header, which phones hide while a connection is open. */}
      {returnTo && (
        <div className="border-cyan/25 bg-cyan/[.06] -mt-2 flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3">
          <p className="text-mist min-w-0 flex-[1_1_16rem] text-sm">
            Connect the pull request’s repository here, then continue where you
            left off.
          </p>
          <Button asChild size="sm">
            <Link href={returnTo}>
              Continue to pull request
              <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      )}

      {connections.length === 0 && !administrator ? (
        <p className="text-mist rounded-3xl border border-line bg-surface/70 p-5 text-sm sm:p-8">
          No code provider is connected yet. Ask an administrator of this
          workspace to connect one.
        </p>
      ) : connections.length === 0 ? (
        <section
          aria-labelledby="connect-first-provider"
          className="@container rounded-3xl border border-line bg-surface/70 p-5 sm:p-8"
        >
          <div className="flex items-start gap-4">
            <span className="bg-lime/10 text-lime grid size-11 shrink-0 place-items-center rounded-2xl">
              <PlugZap className="size-5" />
            </span>
            <div className="min-w-0">
              <h2
                id="connect-first-provider"
                className="text-xl font-medium tracking-[-.01em]"
              >
                Connect your first code provider
              </h2>
              <p className="text-mist mt-1 max-w-2xl text-sm leading-6">
                Bring repositories and their pull requests into your review
                workspace. Each connection is verified with the provider before
                anything is saved.
              </p>
            </div>
          </div>
          <ul className="mt-6 grid gap-3 @3xl:grid-cols-3">
            {providers.map((provider) => (
              <li
                key={provider.id}
                className="flex flex-col gap-4 rounded-2xl border border-line bg-surface p-5"
              >
                <div>
                  <h3 className="text-base font-medium">{provider.label}</h3>
                  <p className="text-mist mt-1 text-xs leading-5">
                    {localMode
                      ? provider.description
                      : provider.hostedDescription}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  className="mt-auto w-fit"
                  onClick={() =>
                    setFormMode({ kind: "create", provider: provider.id })
                  }
                >
                  Connect {provider.label}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] items-start gap-6 md:grid-cols-[280px_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)] lg:items-stretch">
          <ProviderRail
            className={cn(
              "min-w-0 md:min-h-0 lg:h-full",
              mobileDetailOpen && "hidden md:flex",
            )}
            connections={connections}
            repositories={repositories}
            selection={selection}
            search={railSearch}
            onSearchChange={setRailSearch}
            onSelect={handleSelect}
            onAddConnection={
              administrator ? () => setFormMode({ kind: "create" }) : undefined
            }
          />
          <div
            className={cn(
              "min-h-0 min-w-0 md:block lg:h-full lg:overflow-y-auto lg:pr-1 lg:pb-2",
              !mobileDetailOpen && "hidden",
            )}
          >
            <button
              type="button"
              onClick={() => setMobileDetailOpen(false)}
              className="text-mist hover:text-cloud mb-4 flex items-center gap-2 text-xs transition md:hidden"
            >
              <ArrowLeft className="size-3.5" /> All connections
            </button>
            {selectedConnection && (
              <ConnectionDetail
                key={selectedConnection.id}
                connection={selectedConnection}
                importedRepositories={repositories.filter(
                  ({ connectionId }) => connectionId === selectedConnection.id,
                )}
                localMode={localMode}
                authorizationPending={authorizationPending}
                canReauthorize={canReauthorize(selectedConnection)}
                canReplaceToken={canReplaceToken(selectedConnection)}
                onReauthorize={() =>
                  void startHostedAuthorization(selectedConnection.provider)
                }
                onReplaceToken={() =>
                  setFormMode({
                    kind: "replace",
                    connection: selectedConnection,
                  })
                }
                onDisconnect={() =>
                  setConnectionToDisconnect(selectedConnection)
                }
                onImported={handleImported}
                onSelectRepository={(repositoryId) =>
                  handleSelect({ kind: "repository", id: repositoryId })
                }
                onAddConnection={() =>
                  setFormMode({
                    kind: "create",
                    provider: selectedConnection.provider,
                  })
                }
              />
            )}
            {selectedRepository && (
              <RepositoryDetail
                key={selectedRepository.id}
                repository={selectedRepository}
                intakeUpdatePending={updateIntake.isPending}
                reconcilePending={reconcileIntake.isPending}
                onReconcile={() =>
                  reconcileIntake.mutate({
                    repositoryId: selectedRepository.id,
                  })
                }
                onRemove={() => setRepositoryToRemove(selectedRepository)}
                onRequestIntakeChange={(mode) =>
                  setPendingIntake({
                    repositoryId: selectedRepository.id,
                    mode,
                  })
                }
                onAutomaticReviewsChanged={(enabled) =>
                  handleAutomaticReviewsChanged(selectedRepository.id, enabled)
                }
                onRetentionSaved={(retention) =>
                  handleRetentionSaved(selectedRepository.id, retention)
                }
                retentionLimits={retentionLimits}
              />
            )}
          </div>
        </div>
      )}

      {formMode && (
        <ConnectionFormDialog
          key={
            formMode.kind === "replace"
              ? `replace-${formMode.connection.id}`
              : `create-${formMode.provider ?? "any"}`
          }
          mode={formMode}
          localMode={localMode}
          connections={connections}
          authorizationPending={authorizationPending}
          onAuthorize={(provider) => void startHostedAuthorization(provider)}
          onClose={() => setFormMode(undefined)}
          onConnected={handleConnected}
        />
      )}

      {connectionToDisconnect && (
        <ConfirmationDialog
          title={`Disconnect ${connectionToDisconnect.displayName}?`}
          description={
            <>
              Imported repositories and their review history will be removed.
              {localMode
                ? " The locally encrypted provider credential will also be deleted."
                : connectionToDisconnect.credentialKind === "pat"
                  ? " The encrypted personal access token will also be deleted. You can revoke it at the provider as well."
                  : " The App/OAuth authorization record will also be deleted."}
            </>
          }
          confirmLabel="Disconnect"
          confirmVariant="danger"
          pendingLabel={
            <>
              <Loader2 className="size-4 animate-spin" />
              Disconnecting…
            </>
          }
          pending={disconnect.isPending}
          icon={<Trash2 className="size-4 text-red-500 dark:text-red-300" />}
          iconClassName="bg-red-400/10"
          onCancel={() => setConnectionToDisconnect(undefined)}
          onConfirm={() =>
            disconnect.mutate({
              connectionId: connectionToDisconnect.id,
            })
          }
        />
      )}

      {repositoryToRemove && (
        <ConfirmationDialog
          title={`Remove ${repositoryToRemove.owner}/${repositoryToRemove.name}?`}
          description={
            <RemoveRepositoryDescription repository={repositoryToRemove} />
          }
          confirmLabel="Remove repository"
          confirmVariant="danger"
          pendingLabel={
            <>
              <Loader2 className="size-4 animate-spin" />
              Removing…
            </>
          }
          pending={removeRepository.isPending}
          icon={<Trash2 className="size-4 text-red-500 dark:text-red-300" />}
          iconClassName="bg-red-400/10"
          onCancel={() => setRepositoryToRemove(undefined)}
          onConfirm={() =>
            removeRepository.mutate({
              repositoryId: repositoryToRemove.id,
            })
          }
        />
      )}

      {pendingIntake && pendingIntakeRepository && (
        <ConfirmationDialog
          title={
            pendingIntake.mode === "manual"
              ? "Switch to manual intake?"
              : pendingIntake.mode === "assigned"
                ? "Prepare assigned pull requests?"
                : "Prepare every open pull request?"
          }
          description={
            pendingIntake.mode === "manual" ? (
              <>
                ReviewDuck will stop adding new pull requests automatically.
                Reviews already in your queue stay exactly where they are and
                can be removed individually.
              </>
            ) : intakePreview.isLoading ? (
              <span className="flex items-center gap-2">
                <Loader2 className="size-4 animate-spin" />
                Checking the provider before anything is queued…
              </span>
            ) : intakePreview.isError ? (
              <span className="text-coral">{intakePreview.error.message}</span>
            ) : (
              <>
                <span className="block">
                  {pendingIntake.mode === "assigned"
                    ? "ReviewDuck will add pull requests assigned to this connected account or currently requesting its review. A pull request you already reviewed no longer requests your review, so it does not match."
                    : "ReviewDuck will add every open pull request in this repository."}
                </span>
                <IntakePreviewSummary preview={intakePreview.data} />
                {pendingIntakeRepository.automaticReviews && (
                  <span className="mt-3 block text-xs">
                    Automatic AI reviews are on here, so each new review that is
                    not a draft is also reviewed with AI and uses your
                    allowance.
                  </span>
                )}
                <span className="text-mist mt-3 block text-xs">
                  Future matches are added automatically. You can remove any
                  review from your queue or return to Manual at any time.
                </span>
              </>
            )
          }
          icon={
            pendingIntake.mode === "assigned" ? (
              <Users className="text-cyan size-4" />
            ) : pendingIntake.mode === "all" ? (
              <WandSparkles className="text-coral size-4" />
            ) : (
              <ShieldCheck className="text-lime size-4" />
            )
          }
          iconClassName={
            pendingIntake.mode === "assigned"
              ? "bg-cyan/10"
              : pendingIntake.mode === "manual"
                ? "bg-lime/10"
                : undefined
          }
          confirmLabel={
            pendingIntake.mode === "manual"
              ? "Use manual intake"
              : `Enable ${
                  pendingIntake.mode === "assigned"
                    ? "assigned intake"
                    : "all PR intake"
                }`
          }
          confirmDisabled={
            pendingIntake.mode !== "manual" &&
            (intakePreview.isLoading || intakePreview.isError)
          }
          pending={updateIntake.isPending}
          pendingLabel={
            <>
              <Loader2 className="size-4 animate-spin" />
              Updating…
            </>
          }
          onCancel={() => setPendingIntake(undefined)}
          onConfirm={() =>
            updateIntake.mutate({
              repositoryId: pendingIntake.repositoryId,
              mode: pendingIntake.mode,
            })
          }
        />
      )}
    </PageContainer>
  );
}

/** Counts and names the pull requests an intake mode would pick up now. */
function IntakePreviewSummary({
  preview,
}: {
  preview: RouterOutputs["provider"]["previewRepositoryIntake"] | undefined;
}) {
  const matched = preview?.matched ?? 0;
  const listed = preview?.pullRequests ?? [];
  const unlisted = matched - listed.length;
  return (
    <div className="mt-3 rounded-xl border border-line bg-surface-subtle text-xs">
      <p className="px-3 py-2">
        {matched}{" "}
        {matched === 1 ? "pull request matches" : "pull requests match"} ·{" "}
        {preview?.alreadyPrepared ?? 0} already prepared ·{" "}
        {preview?.newReviews ?? 0} new
        {(preview?.keptRemoved ?? 0) > 0 &&
          ` · ${preview?.keptRemoved ?? 0} stay removed`}
      </p>
      {listed.length > 0 && (
        <div className="border-t border-line">
          <ul
            aria-label="Matching pull requests"
            className="max-h-56 overflow-y-auto py-1"
          >
            {listed.map((pullRequest) => (
              <li
                key={pullRequest.number}
                className="flex items-start gap-3 px-3 py-1.5"
              >
                <span className="text-mist w-10 shrink-0 tabular-nums">
                  #{pullRequest.number}
                </span>
                <span className="text-cloud min-w-0 flex-1 wrap-anywhere">
                  {pullRequest.title}
                </span>
                <span
                  className={cn(
                    "shrink-0",
                    pullRequest.outcome === "new" ? "text-lime" : "text-mist",
                  )}
                >
                  {intakeOutcomeLabel[pullRequest.outcome]}
                </span>
              </li>
            ))}
          </ul>
          {unlisted > 0 && (
            <p className="text-mist border-t border-line px-3 py-2">
              +{unlisted} more
            </p>
          )}
        </div>
      )}
    </div>
  );
}
