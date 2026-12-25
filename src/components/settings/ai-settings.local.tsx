"use client";

import { CircleAlert, CircleCheck, Loader2, PlugZap } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { PageContainer } from "~/components/page-container";
import {
  AiPreferencesForm,
  useAiPreferenceDraft,
} from "~/components/settings/ai-preferences-form";
import { AiPromptEditor } from "~/components/settings/ai-prompt-editor";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useUnsavedChangesGuard } from "~/components/unsaved-changes-guard";
import {
  AI_PROVIDER_ID_MAX_LENGTH,
  type AiProviderPreset,
  aiProviderDisplayName,
  aiProviderPresetDefinition,
  aiProviderPresets,
  aiProviderRequiresApiKey,
  matchingAiProviderPreset,
} from "~/lib/ai-provider-presets";
import { isHttpUrl } from "~/lib/http-url";
import { userFacingErrorMessage } from "~/lib/user-facing-error";
import { cn } from "~/lib/utils";
import { validationProblem } from "~/lib/validation-messages";
import { api, type RouterOutputs } from "~/trpc/react";
import { aiHeadersSchema, aiProviderSchema } from "~/validators/ai-fields";

type Configuration = RouterOutputs["ai"]["configuration"];
type SavedConfiguration = NonNullable<Configuration["configuration"]>;
type ProviderCheck = Extract<
  RouterOutputs["ai"]["testConfiguration"],
  { ok: true }
>;

/** Every editable connection field, kept per preset while switching. */
interface ConnectionDraft {
  provider: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  headers: string;
  clearApiKey: boolean;
  clearHeaders: boolean;
}

const emptyConnectionDraft: ConnectionDraft = {
  provider: "",
  model: "",
  baseUrl: "",
  apiKey: "",
  headers: "{}",
  clearApiKey: false,
  clearHeaders: false,
};

const localPreferenceDeployment = {
  kind: "local",
  introduction:
    "Choose when ReviewDuck should call your provider. These save on their own, so you can turn AI off even when the provider is unreachable.",
  deepReviewDescription: {
    available:
      "Ask the assistant for evidence-backed findings when a new revision syncs. One agent runs per changed file.",
    unavailable: "This deployment cannot run a pull-request review.",
  },
  autoPublishDescription: {
    available:
      "Post each publishable finding to the pull request when a review finishes. Leave this off to validate findings first.",
    unavailable:
      "Automatic publishing needs a pull-request review this deployment cannot run.",
  },
  reviewSummaryDescription: {
    available:
      "Keep one comment on the pull request that lists what the latest review found. Each review updates it.",
    unavailable:
      "A review summary needs a pull-request review this deployment cannot run.",
  },
  tokenCapDescription: "Optional cap on one review. Leave empty for no limit.",
} as const;

const fieldClassName =
  "bg-surface text-cloud focus:border-violet/40 h-11 w-full rounded-xl border border-line px-3 text-sm outline-none aria-invalid:border-red-500/50";

/** Attributes that keep phone keyboards from altering identifiers. */
const identifierInputProps = {
  autoCapitalize: "none",
  autoComplete: "off",
  autoCorrect: "off",
  spellCheck: false,
} as const;

/** Parses and validates custom provider headers from JSON input. */
function parseHeaders(value: string) {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      !parsed ||
      Array.isArray(parsed) ||
      typeof parsed !== "object" ||
      Object.values(parsed).some((item) => typeof item !== "string")
    ) {
      return null;
    }
    return parsed as Record<string, string>;
  } catch {
    return null;
  }
}

/** The connection fields exactly as they were saved. */
function savedConnectionDraft(saved: SavedConfiguration): ConnectionDraft {
  const preset = matchingAiProviderPreset(saved.provider);
  return {
    ...emptyConnectionDraft,
    provider: saved.provider,
    model: saved.model,
    baseUrl: saved.baseUrl ?? aiProviderPresets[preset].baseUrl,
  };
}

/** The starting fields for a preset the user has not edited yet. */
function presetConnectionDraft(preset: AiProviderPreset): ConnectionDraft {
  return {
    ...emptyConnectionDraft,
    provider: preset === "custom" ? "" : preset,
    baseUrl: aiProviderPresetDefinition(preset).baseUrl,
  };
}

/** Describes what a successful test proved, in the user's terms. */
function verifiedConnectionDetail(check: ProviderCheck) {
  const reached = check.modelVerified
    ? "found the selected model"
    : "reached the provider";
  const timing = `in ${check.latencyMs.toLocaleString()} ms.`;
  const deploymentNote = check.modelVerified
    ? ""
    : " The deployment name will be used for model requests.";
  switch (check.credentials) {
    case "verified":
      return `Authenticated and ${reached} ${timing}${deploymentNote}`;
    case "unchecked":
      return `${capitalize(reached)} ${timing}${deploymentNote} This provider lists models without a key, so the key is first checked by a model request.`;
    case "none":
      return `${capitalize(reached)} ${timing}${deploymentNote}`;
  }
}

/** Uppercases the first letter of a sentence fragment. */
function capitalize(value: string) {
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

/** Renders and validates the local bring-your-own-provider AI settings. */
export function LocalAiSettings({
  initialConfiguration,
}: {
  initialConfiguration: Configuration;
}) {
  const router = useRouter();
  const utils = api.useUtils();
  const preferences = useAiPreferenceDraft(initialConfiguration);
  const deepReviewAvailable = initialConfiguration.deepReviewAvailable;
  const savedConfiguration = initialConfiguration.configuration;
  const savedDraft = savedConfiguration
    ? savedConnectionDraft(savedConfiguration)
    : null;
  const configuredPreset = savedConfiguration
    ? matchingAiProviderPreset(savedConfiguration.provider)
    : "";
  const [preset, setPreset] = useState<AiProviderPreset | "">(configuredPreset);
  const [draft, setDraft] = useState<ConnectionDraft>(
    savedDraft ?? emptyConnectionDraft,
  );
  const [presetDrafts, setPresetDrafts] = useState<
    Partial<Record<AiProviderPreset, ConnectionDraft>>
  >({});
  const [promptsDirty, setPromptsDirty] = useState(false);
  const [baseUrlTouched, setBaseUrlTouched] = useState(false);
  const [verification, setVerification] = useState<{
    fingerprint: string;
    check: ProviderCheck;
  } | null>(null);
  const [testFailure, setTestFailure] = useState<{
    fingerprint: string;
    message: string;
  } | null>(null);

  /** Applies a partial edit to the connection draft. */
  const updateDraft = (patch: Partial<ConnectionDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));

  const provider = draft.provider.trim();
  const parsedHeaders = parseHeaders(draft.headers);
  const storedForProvider =
    savedConfiguration?.provider === provider ? savedConfiguration : null;
  const hasStoredApiKey = Boolean(storedForProvider?.hasApiKey);
  const hasStoredHeaders = Boolean(storedForProvider?.hasHeaders);
  const presetDefinition = preset
    ? aiProviderPresetDefinition(preset)
    : undefined;
  const apiKeyLabel = presetDefinition?.apiKeyLabel ?? "API key";
  const apiKeyAvailable = Boolean(
    draft.apiKey.trim() || (hasStoredApiKey && !draft.clearApiKey),
  );
  const providerProblem =
    preset === "custom" && provider
      ? validationProblem(aiProviderSchema, provider, "providerId")
      : null;
  const trimmedBaseUrl = draft.baseUrl.trim();
  const baseUrlProblem =
    trimmedBaseUrl && !isHttpUrl(trimmedBaseUrl)
      ? "Enter a full base URL that starts with https:// or http://."
      : null;
  const showBaseUrlProblem = Boolean(baseUrlProblem) && baseUrlTouched;
  const headersProblem =
    parsedHeaders === null
      ? "Enter a JSON object containing string values."
      : validationProblem(aiHeadersSchema, parsedHeaders, "headers");
  const missingRequirement = !preset
    ? "Choose a provider."
    : !provider
      ? "Enter a provider ID."
      : (providerProblem ??
        (!draft.model.trim()
          ? "Enter a model ID."
          : !trimmedBaseUrl
            ? "Enter the provider's base URL."
            : (baseUrlProblem ??
              (aiProviderRequiresApiKey(provider) && !apiKeyAvailable
                ? `Enter the ${apiKeyLabel}.`
                : headersProblem
                  ? `Fix the advanced headers. ${headersProblem}`
                  : null))));
  const byokIsValid = missingRequirement === null;
  const startingDraft =
    savedDraft ?? (preset ? presetConnectionDraft(preset) : null);
  const connectionDirty = startingDraft
    ? draft.provider !== startingDraft.provider ||
      draft.model !== startingDraft.model ||
      draft.baseUrl !== startingDraft.baseUrl ||
      draft.apiKey !== "" ||
      draft.headers.trim() !== "{}" ||
      draft.clearApiKey ||
      draft.clearHeaders
    : false;
  const connectionFingerprint = JSON.stringify(draft);
  const isVerified = verification?.fingerprint === connectionFingerprint;
  const visibleFailure =
    testFailure?.fingerprint === connectionFingerprint ? testFailure : null;

  const leaveGuard = useUnsavedChangesGuard(
    connectionDirty || preferences.dirty || promptsDirty,
    "You have unsaved AI settings on this page. Leave without saving them?",
  );

  /** Refreshes every view that reads the saved AI configuration. */
  const refreshConfiguration = () => {
    void Promise.all([
      utils.ai.configuration.invalidate(),
      utils.workspace.guidance.invalidate(),
    ]);
    router.refresh();
  };
  const testConnection = api.ai.testConfiguration.useMutation();
  const save = api.ai.saveConfiguration.useMutation({
    onSuccess: () => {
      setDraft((current) => ({
        ...current,
        apiKey: "",
        headers: "{}",
        clearApiKey: false,
        clearHeaders: false,
      }));
      setPresetDrafts({});
      setVerification(null);
      refreshConfiguration();
      toast.success("AI configuration saved");
    },
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });
  const savePreferences = api.ai.savePreferences.useMutation({
    onSuccess: () => {
      refreshConfiguration();
      toast.success("AI preferences saved");
    },
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });

  /** Builds the current BYOK connection from the settings form. */
  const byokInput = () => ({
    provider,
    model: draft.model.trim(),
    apiKey: draft.apiKey.trim() || undefined,
    clearApiKey: draft.clearApiKey,
    clearHeaders: draft.clearHeaders,
    headers: parsedHeaders ?? {},
    baseUrl: trimmedBaseUrl || undefined,
    useManagedModels: false as const,
  });

  /** Records a failed test next to the buttons and announces it. */
  const showTestFailure = (fingerprint: string, message: string) => {
    setVerification(null);
    setTestFailure({ fingerprint, message });
    toast.error("Connection failed", { description: message });
  };

  /** Tests the current model configuration and stores its verification proof. */
  const handleTestConnection = async () => {
    const fingerprint = connectionFingerprint;
    setTestFailure(null);
    try {
      const result = await testConnection.mutateAsync(byokInput());
      if (!result.ok) {
        showTestFailure(fingerprint, result.error);
        return;
      }
      setVerification({ fingerprint, check: result });
      toast.success("Provider connection verified");
    } catch (cause) {
      showTestFailure(
        fingerprint,
        userFacingErrorMessage(cause, "Model workflow test failed"),
      );
    }
  };

  /** Switches presets, keeping each preset's edits and the saved values. */
  const handlePresetChange = (next: AiProviderPreset | "") => {
    if (next === preset) return;
    const remembered = preset
      ? { ...presetDrafts, [preset]: draft }
      : presetDrafts;
    setPresetDrafts(remembered);
    setPreset(next);
    if (!next) {
      setDraft(emptyConnectionDraft);
      return;
    }
    setDraft(
      remembered[next] ??
        (next === configuredPreset && savedDraft
          ? savedDraft
          : presetConnectionDraft(next)),
    );
  };

  const savedProviderName = savedConfiguration
    ? aiProviderDisplayName(savedConfiguration.provider)
    : null;
  const canTest = byokIsValid && !testConnection.isPending && !save.isPending;
  const canSave =
    byokIsValid && connectionDirty && isVerified && !save.isPending;

  const status: {
    tone: "pending" | "success" | "error" | "idle";
    title: string;
    detail: string;
  } = testConnection.isPending
    ? {
        tone: "pending",
        title: "Checking provider access…",
        detail:
          "Checking the credentials and confirming that the selected model is available.",
      }
    : save.isPending
      ? {
          tone: "pending",
          title: "Saving the connection…",
          detail: "ReviewDuck will use it as soon as it is stored.",
        }
      : isVerified
        ? {
            tone: "success",
            title: connectionDirty
              ? "Connection verified"
              : "Saved connection verified",
            detail: `${verifiedConnectionDetail(verification.check)}${
              connectionDirty ? " Save to start using it." : ""
            }`,
          }
        : visibleFailure
          ? {
              tone: "error",
              title: "Connection failed",
              detail: visibleFailure.message,
            }
          : savedConfiguration && !connectionDirty
            ? {
                tone: "idle",
                title: "No unsaved changes",
                detail:
                  "ReviewDuck is using the saved connection. Change a field to test and save a different one.",
              }
            : missingRequirement
              ? {
                  tone: "idle",
                  title: connectionDirty
                    ? "Unsaved changes"
                    : "Not ready to test",
                  detail: missingRequirement,
                }
              : {
                  tone: "idle",
                  title: "Unsaved changes",
                  detail: "Test the connection, then save it.",
                };

  return (
    <PageContainer>
      <div className="flex flex-col justify-between gap-6 sm:flex-row sm:items-end">
        <div className="min-w-0">
          <p className="text-violet text-xs font-semibold tracking-[.18em] uppercase">
            AI assistant
          </p>
          <h1 className="font-editorial mt-2 text-3xl font-medium tracking-[-.04em] sm:text-4xl">
            AI that supports your judgment
          </h1>
          <p className="text-mist mt-2 max-w-2xl text-sm leading-6">
            Explanations and reviews run in a scoped, isolated workspace. Source
            files are treated as untrusted input and provider credentials are
            only used for model requests.
          </p>
        </div>
        {savedConfiguration ? (
          <Badge className="border-violet/25 bg-violet/10 text-violet w-fit max-w-full shrink-0 [overflow-wrap:anywhere] sm:max-w-sm">
            {savedProviderName} · {savedConfiguration.model}
          </Badge>
        ) : (
          <Badge className="w-fit shrink-0 whitespace-nowrap">
            No provider saved
          </Badge>
        )}
      </div>

      <div className="@container mt-8">
        <div className="grid items-start gap-4 @5xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <section
            aria-labelledby="ai-provider-heading"
            className="bg-surface/70 @container min-w-0 overflow-hidden rounded-2xl border border-line"
          >
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-5 sm:px-6">
              <div className="min-w-0 flex-1 basis-64">
                <h2 id="ai-provider-heading" className="text-base font-medium">
                  Model provider
                </h2>
                <p className="text-mist mt-1 text-xs leading-5">
                  Connect a local model or your own hosted endpoint. ReviewDuck
                  tests the endpoint, credentials, and model without spending
                  inference tokens before it saves them.
                </p>
              </div>
              <Badge
                className={cn(
                  "shrink-0 whitespace-nowrap",
                  savedConfiguration && "border-lime/25 bg-lime/10 text-lime",
                )}
              >
                {savedConfiguration ? "Connected" : "Not connected"}
              </Badge>
            </div>

            {savedConfiguration && (
              <dl
                aria-label="Saved connection"
                className="grid gap-3 border-b border-line px-5 py-4 text-xs sm:px-6 @md:grid-cols-2"
              >
                <SavedConnectionItem
                  label="Provider"
                  value={savedProviderName}
                />
                <SavedConnectionItem
                  label="Model"
                  value={savedConfiguration.model}
                  mono
                />
                <SavedConnectionItem
                  label="Endpoint"
                  value={savedConfiguration.baseUrl || "Not set"}
                  mono
                />
                <SavedConnectionItem
                  label="Credentials"
                  value={`${
                    savedConfiguration.hasApiKey
                      ? "API key stored"
                      : "No API key stored"
                  }${savedConfiguration.hasHeaders ? " · headers stored" : ""}`}
                />
              </dl>
            )}

            <div className="grid gap-5 px-5 py-5 sm:px-6 @lg:grid-cols-2 @lg:gap-x-6">
              <div className="grid content-start gap-2">
                <label
                  htmlFor="ai-provider-preset"
                  className="text-cloud text-sm font-medium"
                >
                  Provider
                </label>
                <select
                  id="ai-provider-preset"
                  value={preset}
                  onChange={(event) =>
                    handlePresetChange(
                      event.target.value as AiProviderPreset | "",
                    )
                  }
                  className={fieldClassName}
                >
                  <option value="" disabled={preset !== ""}>
                    Select a provider
                  </option>
                  {Object.entries(aiProviderPresets).map(([value, item]) => (
                    <option key={value} value={value}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </div>
              {preset === "custom" && (
                <div className="grid content-start gap-2">
                  <label
                    htmlFor="ai-provider-id"
                    className="text-cloud text-sm font-medium"
                  >
                    Provider ID
                  </label>
                  <input
                    id="ai-provider-id"
                    value={draft.provider}
                    onChange={(event) =>
                      updateDraft({ provider: event.target.value })
                    }
                    placeholder="my-provider"
                    maxLength={AI_PROVIDER_ID_MAX_LENGTH}
                    aria-invalid={Boolean(providerProblem) || undefined}
                    aria-describedby="ai-provider-id-rule"
                    {...identifierInputProps}
                    className={cn(fieldClassName, "font-mono")}
                  />
                  <p
                    id="ai-provider-id-rule"
                    className={cn(
                      "text-xs leading-5",
                      providerProblem
                        ? "text-red-700 dark:text-red-300"
                        : "text-fog",
                    )}
                  >
                    {providerProblem ??
                      "Lowercase letters, digits, - and _, such as my-provider."}
                  </p>
                </div>
              )}
              {presetDefinition?.connectionHelp && (
                <p className="text-mist text-xs leading-5 @lg:col-span-2">
                  {presetDefinition.connectionHelp}{" "}
                  {presetDefinition.documentationUrl && (
                    <a
                      href={presetDefinition.documentationUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-violet underline underline-offset-2"
                    >
                      Provider documentation
                    </a>
                  )}
                </p>
              )}
              <div
                className={cn(
                  "grid content-start gap-2",
                  preset === "custom" && "@lg:col-span-2",
                )}
              >
                <label
                  htmlFor="ai-provider-model"
                  className="text-cloud text-sm font-medium"
                >
                  Model
                </label>
                <input
                  id="ai-provider-model"
                  value={draft.model}
                  onChange={(event) =>
                    updateDraft({ model: event.target.value })
                  }
                  placeholder={presetDefinition?.modelPlaceholder}
                  {...identifierInputProps}
                  className={cn(fieldClassName, "font-mono")}
                />
              </div>
              <div className="grid content-start gap-2 @lg:col-span-2">
                <label
                  htmlFor="ai-provider-base-url"
                  className="text-cloud text-sm font-medium"
                >
                  Base URL
                </label>
                <input
                  id="ai-provider-base-url"
                  type="url"
                  inputMode="url"
                  value={draft.baseUrl}
                  onChange={(event) =>
                    updateDraft({ baseUrl: event.target.value })
                  }
                  onBlur={() => setBaseUrlTouched(true)}
                  placeholder={
                    presetDefinition?.baseUrlPlaceholder ??
                    "https://provider.example.com/v1"
                  }
                  aria-invalid={showBaseUrlProblem || undefined}
                  aria-describedby={
                    showBaseUrlProblem ? "ai-base-url-hint" : undefined
                  }
                  {...identifierInputProps}
                  className={fieldClassName}
                />
                {showBaseUrlProblem && (
                  <p
                    id="ai-base-url-hint"
                    className="text-xs leading-5 text-red-700 dark:text-red-300"
                  >
                    {baseUrlProblem}
                  </p>
                )}
              </div>
              <div className="grid content-start gap-2 @lg:col-span-2">
                <label
                  htmlFor="ai-provider-api-key"
                  className="text-cloud flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium"
                >
                  {apiKeyLabel}
                  {presetDefinition?.apiKeyRequired ? null : (
                    <span className="text-fog text-xs font-normal">
                      Optional
                    </span>
                  )}
                  {hasStoredApiKey && (
                    <span className="text-lime text-xs font-normal">
                      A key is already stored
                    </span>
                  )}
                </label>
                <input
                  id="ai-provider-api-key"
                  type="password"
                  value={draft.apiKey}
                  onChange={(event) =>
                    updateDraft({
                      apiKey: event.target.value,
                      clearApiKey: false,
                    })
                  }
                  placeholder={
                    hasStoredApiKey
                      ? "Leave blank to keep the stored key"
                      : presetDefinition?.apiKeyPlaceholder
                  }
                  {...identifierInputProps}
                  className={cn(fieldClassName, "font-mono")}
                />
                {(hasStoredApiKey || presetDefinition?.apiKeyUrl) && (
                  <div className="flex flex-wrap items-center justify-between gap-x-4">
                    {hasStoredApiKey && (
                      <label className="text-mist flex min-h-11 cursor-pointer items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={draft.clearApiKey}
                          onChange={(event) =>
                            updateDraft({ clearApiKey: event.target.checked })
                          }
                          className="accent-violet size-4"
                        />
                        Remove the stored key when saving
                      </label>
                    )}
                    {presetDefinition?.apiKeyUrl && (
                      <a
                        href={presetDefinition.apiKeyUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-violet inline-flex min-h-11 items-center text-xs underline underline-offset-2"
                      >
                        Where to get an API key
                      </a>
                    )}
                  </div>
                )}
              </div>
            </div>
            <details className="border-t border-line px-5 py-4 sm:px-6">
              <summary className="text-cloud flex min-h-11 cursor-pointer items-center text-sm font-medium">
                Advanced headers
              </summary>
              <div className="mt-2 grid gap-2">
                <label
                  htmlFor="ai-provider-headers"
                  className="text-mist text-xs leading-5"
                >
                  Optional JSON object of string headers. Leave {"{}"} to keep
                  any encrypted headers already stored.
                </label>
                <textarea
                  id="ai-provider-headers"
                  rows={4}
                  {...identifierInputProps}
                  value={draft.headers}
                  onChange={(event) =>
                    updateDraft({
                      headers: event.target.value,
                      clearHeaders: false,
                    })
                  }
                  placeholder={'{"api-key":"…","x-provider-version":"…"}'}
                  aria-invalid={Boolean(headersProblem) || undefined}
                  className="bg-surface text-cloud focus:border-violet/40 rounded-xl border border-line px-3 py-3 font-mono text-xs outline-none aria-invalid:border-red-500/50"
                />
                {headersProblem && (
                  <p className="text-xs text-red-700 dark:text-red-300">
                    {headersProblem}
                  </p>
                )}
                {hasStoredHeaders && (
                  <label className="text-mist flex min-h-11 w-fit cursor-pointer items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={draft.clearHeaders}
                      onChange={(event) =>
                        updateDraft({ clearHeaders: event.target.checked })
                      }
                      className="accent-violet size-4"
                    />
                    Remove the stored headers when saving
                  </label>
                )}
              </div>
            </details>
            <div className="flex flex-col gap-4 border-t border-line px-5 py-4 sm:px-6 @2xl:flex-row @2xl:items-center">
              <div
                className="flex min-w-0 flex-1 items-start gap-3"
                role="status"
                aria-live="polite"
              >
                {status.tone === "pending" ? (
                  <Loader2 className="text-violet mt-0.5 size-5 shrink-0 animate-spin" />
                ) : status.tone === "success" ? (
                  <CircleCheck className="text-lime mt-0.5 size-5 shrink-0" />
                ) : status.tone === "error" ? (
                  <CircleAlert className="mt-0.5 size-5 shrink-0 text-red-700 dark:text-red-300" />
                ) : (
                  <PlugZap className="text-mist mt-0.5 size-5 shrink-0" />
                )}
                <div className="min-w-0">
                  <p className="text-cloud text-sm font-semibold">
                    {status.title}
                  </p>
                  <p
                    className={cn(
                      "mt-0.5 text-xs leading-5 [overflow-wrap:anywhere]",
                      status.tone === "error"
                        ? "text-red-700 dark:text-red-300"
                        : "text-mist",
                    )}
                  >
                    {status.detail}
                  </p>
                </div>
              </div>
              <div className="grid shrink-0 gap-2 @md:grid-cols-2">
                <Button
                  variant="secondary"
                  disabled={!canTest}
                  onClick={handleTestConnection}
                >
                  {testConnection.isPending ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <PlugZap className="size-4" />
                  )}
                  {isVerified ? "Test again" : "Test connection"}
                </Button>
                <Button
                  variant={canSave ? "primary" : "secondary"}
                  disabled={!canSave}
                  onClick={() => save.mutate(byokInput())}
                >
                  {save.isPending && (
                    <Loader2 className="size-4 animate-spin" />
                  )}
                  Save & use model
                </Button>
              </div>
            </div>
          </section>

          <AiPreferencesForm
            values={preferences.values}
            onValuesChange={preferences.setValues}
            deepReviewAvailable={deepReviewAvailable}
            deployment={localPreferenceDeployment}
            persistence={{
              pending: savePreferences.isPending,
              dirty: preferences.dirty,
              onSave: () =>
                savePreferences.mutate({
                  mode: preferences.values.mode,
                  reviewPullRequests: preferences.values.reviewPullRequests,
                  autoPublishFindings: preferences.values.autoPublishFindings,
                  publishReviewSummary: preferences.values.publishReviewSummary,
                  maxReviewTokens: preferences.maxReviewTokens.cap,
                }),
            }}
          />
        </div>
      </div>
      {initialConfiguration.canEditPrompts && (
        <AiPromptEditor onDirtyChange={setPromptsDirty} />
      )}
      {leaveGuard}
    </PageContainer>
  );
}

/** Renders one saved-connection fact without truncating long values. */
function SavedConnectionItem({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string | null;
  mono?: boolean;
}) {
  return (
    <div className="bg-surface-subtle min-w-0 rounded-xl border border-line px-3 py-2.5">
      <dt className="text-fog">{label}</dt>
      <dd
        className={cn(
          "text-cloud mt-1 [overflow-wrap:anywhere]",
          mono && "font-mono",
        )}
      >
        {value}
      </dd>
    </div>
  );
}
