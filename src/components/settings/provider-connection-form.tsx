"use client";

import { useMutation } from "@tanstack/react-query";
import { Check, CircleAlert, Loader2, ShieldCheck, X } from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  type ProviderConnectionMethod,
  ProviderConnectionMethodPicker,
} from "~/components/settings/provider-connection-method";
import { ProviderTokenGuide } from "~/components/settings/provider-token-guide";
import { Button } from "~/components/ui/button";
import { modalSurfaceClassName } from "~/components/ui/modal-surface";
import { hasHostedAuthorization } from "~/lib/hosted-provider-authorization";
import { parseProviderBaseUrl } from "~/lib/provider-base-url";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { cn } from "~/lib/utils";
import { api, type RouterInputs } from "~/trpc/react";
import { type Connection, type Provider, providers } from "./provider-common";

/** Distinguishes creating a connection from replacing an existing token. */
export type ConnectionFormMode =
  | { kind: "create"; provider?: Provider }
  | { kind: "replace"; connection: Connection };

type ConnectInput = RouterInputs["provider"]["connect"];

/**
 * Viewport width from which the token guide starts expanded: beside the form
 * on wide screens, below it on tablets. Phones keep it collapsed so the form
 * fields and the submit button share the first screen.
 */
const EXPANDED_GUIDE_MEDIA_QUERY = "(min-width: 640px)";

const inputClassName =
  "bg-surface text-cloud h-11 w-full rounded-xl border border-line px-4 text-sm outline-none transition placeholder:text-mist/70 focus:border-lime/50 focus-visible:ring-2 focus-visible:ring-lime/40 aria-[invalid=true]:border-coral/60 disabled:opacity-60";

/** Returns whether the token guide has room to start expanded. */
function hasRoomForExpandedGuide() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(EXPANDED_GUIDE_MEDIA_QUERY).matches
  );
}

/** Labels one form field with whether it is required. */
function FieldLabel({
  children,
  htmlFor,
  required,
}: {
  children: ReactNode;
  htmlFor: string;
  required: boolean;
}) {
  return (
    <span className="flex items-baseline justify-between gap-3">
      <label htmlFor={htmlFor} className="text-cloud text-xs font-medium">
        {children}
      </label>
      <span className="text-mist text-[11px]">
        {required ? "Required" : "Optional"}
      </span>
    </span>
  );
}

/** Renders the modal that connects a provider or replaces a saved token. */
export function ConnectionFormDialog({
  authorizationPending,
  connections,
  localMode,
  mode,
  onAuthorize,
  onClose,
  onConnected,
}: {
  authorizationPending: boolean;
  connections: Connection[];
  localMode: boolean;
  mode: ConnectionFormMode;
  onAuthorize: (provider: Provider) => void;
  onClose: () => void;
  onConnected: (connection: Connection, replaced: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const fieldId = useId();
  const editingConnection =
    mode.kind === "replace" ? mode.connection : undefined;
  const [provider, setProvider] = useState<Provider>(
    editingConnection?.provider ??
      (mode.kind === "create" ? (mode.provider ?? "github") : "github"),
  );
  const [connectionMethod, setConnectionMethod] =
    useState<ProviderConnectionMethod>(
      editingConnection || localMode || !hasHostedAuthorization(provider)
        ? "pat"
        : "managed",
    );
  const [token, setToken] = useState("");
  const [account, setAccount] = useState(editingConnection?.displayName ?? "");
  const [baseUrl, setBaseUrl] = useState(editingConnection?.baseUrl ?? "");
  const [baseUrlTouched, setBaseUrlTouched] = useState(false);
  const [guideOpenByDefault] = useState(hasRoomForExpandedGuide);
  const utils = api.useUtils();
  const verification = useRef<AbortController | undefined>(undefined);
  // A double click submits twice before the pending state renders; this flag
  // is set synchronously so the second submission is dropped.
  const submitting = useRef(false);
  const connect = useMutation({
    // The controller exists from submission, so Cancel also stops a request
    // that is still queued while the browser is offline.
    mutationFn: ({
      input,
      signal,
    }: {
      input: ConnectInput;
      signal: AbortSignal;
    }) => {
      signal.throwIfAborted();
      return utils.client.provider.connect.mutate(input, { signal });
    },
    onSuccess: (connection) => {
      if (connection) onConnected(connection, Boolean(editingConnection));
    },
    onSettled: () => {
      submitting.current = false;
      verification.current = undefined;
    },
  });
  const pending = connect.isPending || authorizationPending;

  /** Closes the dialog, abandoning a verification that is still running. */
  function close() {
    if (authorizationPending) return;
    verification.current?.abort();
    onClose();
  }

  useEffect(() => {
    const element = dialog.current;
    const previousFocus = document.activeElement as HTMLElement | null;
    if (element && !element.open) {
      if (typeof element.showModal === "function") element.showModal();
      else element.setAttribute("open", "");
    }
    return () => {
      if (element?.open && typeof element.close === "function") element.close();
      previousFocus?.focus();
    };
  }, []);

  useEffect(() => {
    /** Dismisses the modal independently of which element currently has focus. */
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || authorizationPending) return;
      event.preventDefault();
      event.stopPropagation();
      verification.current?.abort();
      onClose();
    }

    document.addEventListener("keydown", dismissOnEscape, true);
    return () => document.removeEventListener("keydown", dismissOnEscape, true);
  }, [authorizationPending, onClose]);

  const providerLabel =
    providers.find(({ id }) => id === provider)?.label ?? "provider";
  const requiresConnectionLabel = connections.some(
    (connection) =>
      connection.provider === provider &&
      connection.id !== editingConnection?.id,
  );
  const usesTokenForm =
    Boolean(editingConnection) ||
    localMode ||
    !hasHostedAuthorization(provider) ||
    connectionMethod === "pat";
  const showsUrlField =
    provider === "azure_devops" || (localMode && provider !== "bitbucket");
  const urlRequired = provider === "azure_devops";
  const parsedBaseUrl = parseProviderBaseUrl(baseUrl);
  const urlProblem =
    showsUrlField && !parsedBaseUrl.ok ? parsedBaseUrl.message : undefined;
  const shownUrlProblem = baseUrlTouched ? urlProblem : undefined;
  const urlLabel =
    provider === "azure_devops"
      ? "Organization URL"
      : `${provider === "github" ? "Enterprise" : "Custom"} API URL`;
  const blockingReason = !token.trim()
    ? "Paste a token to continue."
    : urlRequired && !baseUrl.trim()
      ? "Enter the organization URL to continue."
      : urlProblem
        ? `Check the ${urlLabel}.`
        : requiresConnectionLabel && !account.trim()
          ? `Name this connection to tell it apart from your other ${providerLabel} connection.`
          : undefined;
  const hintId = `${fieldId}-submit-hint`;

  /** Switches the create form to another provider and clears provider input. */
  function selectProvider(nextProvider: Provider) {
    if (nextProvider === provider) return;
    setProvider(nextProvider);
    // The token belongs to the provider it was created for; carrying it across
    // a switch would send that secret to a different provider's host.
    setToken("");
    setBaseUrl("");
    setBaseUrlTouched(false);
    setConnectionMethod(
      localMode || !hasHostedAuthorization(nextProvider) ? "pat" : "managed",
    );
    connect.reset();
  }

  /** Verifies the token once, however often the form is submitted. */
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!usesTokenForm) {
      if (!pending) onAuthorize(provider);
      return;
    }
    if (submitting.current || pending || blockingReason) return;
    submitting.current = true;
    const controller = new AbortController();
    verification.current = controller;
    connect.mutate({
      input: {
        connectionId: editingConnection?.id,
        provider,
        displayName: account.trim() || undefined,
        accessToken: token.trim(),
        baseUrl: parsedBaseUrl.ok ? parsedBaseUrl.url : undefined,
      },
      signal: controller.signal,
    });
  }

  const urlField = showsUrlField && (
    <div className="grid gap-2">
      <FieldLabel htmlFor={`${fieldId}-url`} required={urlRequired}>
        {urlLabel}
      </FieldLabel>
      <input
        id={`${fieldId}-url`}
        type="url"
        inputMode="url"
        autoComplete="off"
        spellCheck={false}
        value={baseUrl}
        disabled={connect.isPending}
        aria-invalid={shownUrlProblem ? true : undefined}
        aria-describedby={`${fieldId}-url-hint`}
        onChange={(event) => {
          setBaseUrl(event.target.value);
          connect.reset();
        }}
        onBlur={() => setBaseUrlTouched(true)}
        placeholder={
          provider === "azure_devops"
            ? "https://dev.azure.com/acme"
            : provider === "github"
              ? "https://github.example.com/api/v3"
              : "https://gitlab.example.com/api/v4"
        }
        className={inputClassName}
      />
      <p
        id={`${fieldId}-url-hint`}
        className={cn(
          "text-[11px] leading-4",
          shownUrlProblem ? "text-coral" : "text-mist",
        )}
      >
        {shownUrlProblem ??
          (provider === "azure_devops"
            ? "Use the organization this token was created for. Add another connection for each additional organization."
            : provider === "github"
              ? "Only for GitHub Enterprise Server. Leave empty for github.com."
              : "Only for self-managed GitLab. Leave empty for gitlab.com.")}
      </p>
    </div>
  );

  const form = (
    <div className="grid gap-5">
      {!editingConnection && (
        <fieldset disabled={pending} className="@container/providers">
          <legend className="text-cloud text-xs font-medium">Provider</legend>
          <div className="mt-2 grid grid-cols-2 gap-2 @sm/providers:grid-cols-4">
            {providers.map((item) => {
              const selected = provider === item.id;
              return (
                <label
                  key={item.id}
                  className={cn(
                    "flex min-h-11 cursor-pointer items-center justify-center gap-1 rounded-xl border px-1.5 py-2 text-center text-xs font-medium transition has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-lime/45 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60",
                    selected
                      ? "border-lime/40 bg-lime/[.07] text-cloud"
                      : "border-line bg-surface/70 text-mist hover:bg-surface-hover hover:text-cloud",
                  )}
                >
                  <input
                    type="radio"
                    name={`${fieldId}-provider`}
                    value={item.id}
                    checked={selected}
                    onChange={() => selectProvider(item.id)}
                    className="sr-only"
                  />
                  {selected && (
                    <Check
                      className="text-lime size-3 shrink-0"
                      aria-hidden="true"
                    />
                  )}
                  {item.label}
                </label>
              );
            })}
          </div>
        </fieldset>
      )}
      {!editingConnection && !localMode && hasHostedAuthorization(provider) && (
        <ProviderConnectionMethodPicker
          disabled={pending}
          provider={provider}
          method={connectionMethod}
          onChange={(method) => {
            setConnectionMethod(method);
            setBaseUrl("");
            setBaseUrlTouched(false);
            if (method === "managed") setToken("");
            connect.reset();
          }}
        />
      )}
      {usesTokenForm ? (
        <>
          {urlRequired && urlField}
          <div className="grid gap-2">
            <FieldLabel htmlFor={`${fieldId}-token`} required>
              {provider === "github"
                ? "Fine-grained personal access token"
                : provider === "azure_devops"
                  ? "Personal access token"
                  : provider === "bitbucket"
                    ? "API token"
                    : "Access token"}
            </FieldLabel>
            <input
              id={`${fieldId}-token`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={token}
              disabled={connect.isPending}
              aria-describedby={`${fieldId}-token-hint`}
              onChange={(event) => {
                setToken(event.target.value);
                connect.reset();
              }}
              placeholder="Paste the token value"
              className={cn(inputClassName, "font-mono")}
            />
            <p
              id={`${fieldId}-token-hint`}
              className="text-mist text-[11px] leading-4"
            >
              {localMode
                ? "Stored encrypted in your local data volume. ReviewDuck never displays the token after connection."
                : "Stored with workspace-bound AES-256-GCM encryption. ReviewDuck never displays the token after connection."}
            </p>
          </div>
          <div className="grid gap-2">
            <FieldLabel
              htmlFor={`${fieldId}-label`}
              required={requiresConnectionLabel}
            >
              Connection label
            </FieldLabel>
            <input
              id={`${fieldId}-label`}
              value={account}
              disabled={connect.isPending}
              aria-describedby={`${fieldId}-label-hint`}
              onChange={(event) => {
                setAccount(event.target.value);
                connect.reset();
              }}
              placeholder={`e.g. Work ${providerLabel}`}
              className={inputClassName}
            />
            <p
              id={`${fieldId}-label-hint`}
              className="text-mist text-[11px] leading-4"
            >
              {requiresConnectionLabel
                ? `You already have a ${providerLabel} connection. Name this one after the resource owner, such as “acme-inc”.`
                : "Defaults to the account name the token belongs to."}
            </p>
          </div>
          {!urlRequired && urlField}
          {connect.error && (
            <div
              role="alert"
              className="border-coral/30 bg-coral/[.065] text-cloud flex gap-3 rounded-xl border px-4 py-3"
            >
              <CircleAlert className="text-coral mt-0.5 size-4 shrink-0" />
              <div>
                <p className="text-xs font-medium">Connection failed</p>
                <p className="text-mist mt-1 text-xs leading-5">
                  {userFacingErrorMessage(connect.error)}
                </p>
              </div>
            </div>
          )}
        </>
      ) : (
        <p className="text-mist text-sm leading-6">
          Authorization happens on the provider. ReviewDuck stores the resulting
          App or OAuth identity and never receives your password.
        </p>
      )}
    </div>
  );

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      className={cn(
        modalSurfaceClassName,
        "z-[70] items-center justify-center p-4 backdrop:bg-black/65 backdrop:backdrop-blur-sm",
      )}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <form
        noValidate
        onSubmit={submit}
        className={cn(
          "bg-panel @container relative flex max-h-[min(88dvh,56rem)] w-full flex-col overflow-hidden rounded-2xl border border-line-strong shadow-2xl shadow-black/30",
          usesTokenForm ? "max-w-5xl" : "max-w-xl",
        )}
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-line px-5 py-4 sm:px-6">
          <div>
            <h2 id={titleId} className="text-cloud text-base font-semibold">
              {editingConnection
                ? `Replace token for ${editingConnection.displayName}`
                : "Add a provider connection"}
            </h2>
            <p className="text-mist mt-1 text-xs leading-5">
              {editingConnection
                ? "The saved token is never displayed. Paste a replacement; repositories and review history stay connected."
                : localMode
                  ? "Access tokens are encrypted before they are stored in your local data volume."
                  : "Use the provider's authorization flow, or connect with an encrypted access token when organization policy requires it."}
            </p>
          </div>
          <button
            type="button"
            aria-label="Close"
            disabled={authorizationPending}
            onClick={close}
            className="text-mist hover:text-cloud grid size-9 shrink-0 place-items-center rounded-full transition hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-lime/45 focus-visible:outline-none"
          >
            <X className="size-4" />
          </button>
        </div>
        {usesTokenForm ? (
          <div className="min-h-0 flex-1 overflow-y-auto @4xl:grid @4xl:grid-cols-[minmax(0,25rem)_minmax(0,1fr)] @4xl:overflow-hidden">
            <div className="px-5 py-5 sm:px-6 @4xl:overflow-y-auto">{form}</div>
            <div className="bg-surface-subtle/60 grid auto-rows-max content-start gap-4 border-t border-line px-5 py-5 sm:px-6 @4xl:overflow-y-auto @4xl:border-t-0 @4xl:border-l">
              <ProviderTokenGuide
                key={provider}
                provider={provider}
                baseUrl={parsedBaseUrl.ok ? parsedBaseUrl.url : undefined}
                defaultOpen={guideOpenByDefault}
              />
              {!localMode && (
                <div className="border-line bg-surface text-mist flex gap-3 rounded-xl border px-4 py-3 text-xs leading-5">
                  <ShieldCheck className="text-lime mt-0.5 size-4 shrink-0" />
                  <p>
                    The listed permissions cover source, comments, review
                    decisions, and merge. ReviewDuck also tries to enable
                    provider event delivery; if your account cannot manage
                    hooks, the connection still works and you can fetch updates
                    with <span className="text-cloud">Check now</span>.
                  </p>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6">
            {form}
          </div>
        )}
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-2 border-t border-line px-5 py-4 sm:px-6">
          {usesTokenForm && (
            <p
              id={hintId}
              aria-live="polite"
              className="text-mist mr-auto min-w-0 basis-full text-xs leading-5 @lg:basis-0 @lg:grow"
            >
              {connect.isPending
                ? `Checking the token with ${providerLabel}…`
                : blockingReason}
            </p>
          )}
          <Button
            type="button"
            variant="ghost"
            disabled={authorizationPending}
            onClick={close}
          >
            Cancel
          </Button>
          {usesTokenForm ? (
            <Button
              type="submit"
              disabled={Boolean(blockingReason) || pending}
              aria-describedby={blockingReason ? hintId : undefined}
            >
              {connect.isPending && <Loader2 className="size-4 animate-spin" />}
              {editingConnection ? "Verify & replace" : "Verify & connect"}
            </Button>
          ) : (
            <Button type="submit" disabled={pending}>
              {authorizationPending && (
                <Loader2 className="size-4 animate-spin" />
              )}
              Authorize with {providerLabel}
            </Button>
          )}
        </div>
      </form>
    </dialog>
  );
}
