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
import {
  type AiProviderPreset,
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

const localPreferenceDeployment = {
  kind: "local",
  introduction:
    "Choose when ReviewDuck should call your provider. These save with the connection below.",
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
  tokenCapDescription: "Optional cap on one review. Leave empty for no limit.",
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

/** Renders and validates the managed-model and BYOK AI settings. */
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
  const configuredPreset = savedConfiguration
    ? matchingAiProviderPreset(savedConfiguration.provider)
    : "";
  const [preset, setPreset] = useState<AiProviderPreset | "">(configuredPreset);
  const [provider, setProvider] = useState(savedConfiguration?.provider ?? "");
  const [model, setModel] = useState(savedConfiguration?.model ?? "");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState<string>(
    savedConfiguration?.baseUrl ??
      (configuredPreset ? aiProviderPresets[configuredPreset].baseUrl : ""),
  );
  const [clearApiKey, setClearApiKey] = useState(false);
  const [clearHeaders, setClearHeaders] = useState(false);
  const [headers, setHeaders] = useState("{}");
  const [baseUrlTouched, setBaseUrlTouched] = useState(false);
  const parsedHeaders = parseHeaders(headers);
  const trimmedApiKey = apiKey.trim();
  const trimmedBaseUrl = baseUrl.trim();
  const providerProblem =
    preset === "custom" && provider.trim()
      ? validationProblem(aiProviderSchema, provider, "providerId")
      : null;
  const baseUrlProblem =
    trimmedBaseUrl && !isHttpUrl(trimmedBaseUrl)
      ? "Enter the full URL, starting with http:// or https://."
      : null;
  const showBaseUrlProblem = Boolean(baseUrlProblem) && baseUrlTouched;
  const headersProblem =
    parsedHeaders === null
      ? "Enter a JSON object containing string values."
      : validationProblem(aiHeadersSchema, parsedHeaders, "headers");
  const hasStoredApiKey = Boolean(
    initialConfiguration.configuration?.provider === provider &&
      initialConfiguration.configuration.hasApiKey,
  );
  const hasStoredHeaders = Boolean(
    initialConfiguration.configuration?.provider === provider &&
      initialConfiguration.configuration.hasHeaders,
  );
  const presetDefinition = preset
    ? aiProviderPresetDefinition(preset)
    : undefined;
  const apiKeyAvailable = Boolean(
    trimmedApiKey || (hasStoredApiKey && !clearApiKey),
  );
  const connectionFingerprint = JSON.stringify([
    provider,
    model,
    apiKey,
    baseUrl,
    clearApiKey,
    clearHeaders,
    headers,
  ]);
  const [verification, setVerification] = useState<{
    fingerprint: string;
    latencyMs: number;
    modelVerified: boolean;
  } | null>(null);
  const [testFailure, setTestFailure] = useState<{
    fingerprint: string;
    message: string;
  } | null>(null);
  const isVerified = verification?.fingerprint === connectionFingerprint;
  const visibleFailure =
    testFailure?.fingerprint === connectionFingerprint ? testFailure : null;
  const byokIsValid =
    Boolean(model) &&
    Boolean(provider) &&
    Boolean(trimmedBaseUrl) &&
    !providerProblem &&
    !baseUrlProblem &&
    !headersProblem &&
    (!aiProviderRequiresApiKey(provider) || apiKeyAvailable);
  const testConnection = api.ai.testConfiguration.useMutation();
  const save = api.ai.saveConfiguration.useMutation({
    onSuccess: () => {
      setApiKey("");
      setVerification(null);
      void Promise.all([
        utils.ai.configuration.invalidate(),
        utils.workspace.guidance.invalidate(),
      ]);
      router.refresh();
      toast.success("AI configuration saved");
    },
    onError: (error) => toast.error(userFacingErrorMessage(error)),
  });

  /** Builds the current BYOK configuration from the settings form. */
  const byokInput = () => ({
    provider,
    model,
    apiKey: trimmedApiKey || undefined,
    clearApiKey,
    clearHeaders,
    headers: parsedHeaders ?? {},
    baseUrl: trimmedBaseUrl || undefined,
    useManagedModels: false as const,
    mode: preferences.values.mode,
    reviewPullRequests: preferences.values.reviewPullRequests,
    autoPublishFindings: preferences.values.autoPublishFindings,
    maxReviewTokens: preferences.maxReviewTokens.cap,
  });

  /** Tests the current model configuration and stores its verification proof. */
  const handleTestConnection = async () => {
    const fingerprint = connectionFingerprint;
    setTestFailure(null);
    try {
      const result = await testConnection.mutateAsync(byokInput());
      if (!result.ok) {
        setVerification(null);
        setTestFailure({ fingerprint, message: result.error });
        return;
      }
      setVerification({
        fingerprint,
        latencyMs: result.latencyMs,
        modelVerified: result.modelVerified,
      });
      toast.success("Provider connection verified");
    } catch (cause) {
      const message = userFacingErrorMessage(
        cause,
        "Model workflow test failed",
      );
      setVerification(null);
      setTestFailure({ fingerprint, message });
    }
  };

  const savedPresetLabel = savedConfiguration
    ? aiProviderPresets[matchingAiProviderPreset(savedConfiguration.provider)]
        .label
    : null;
  const canTest = byokIsValid && !testConnection.isPending && !save.isPending;
  const canSave =
    byokIsValid &&
    isVerified &&
    preferences.maxReviewTokens.valid &&
    !save.isPending;

  return (
    <PageContainer>
      <div className="flex flex-col justify-between gap-6 sm:flex-row sm:items-end">
        <div>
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
          <Badge className="border-violet/25 bg-violet/10 text-violet w-fit">
            {savedPresetLabel} · {savedConfiguration.model}
          </Badge>
        ) : (
          <Badge className="w-fit">No provider saved</Badge>
        )}
      </div>

      <div className="mt-8 grid gap-4 lg:grid-cols-2">
        <section
          aria-labelledby="ai-connection-status-heading"
          className="bg-surface/70 flex min-w-0 flex-col rounded-2xl border border-line p-5 sm:p-6"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2
                id="ai-connection-status-heading"
                className="text-mist text-xs font-medium tracking-wide uppercase"
              >
                Provider status
              </h2>
              <p className="text-fog mt-2 text-xs leading-5">
                ReviewDuck checks the endpoint and credentials without spending
                inference tokens. It also confirms the selected model when the
                provider lists request model IDs.
              </p>
            </div>
            {savedConfiguration && (
              <Badge
                className={
                  isVerified ? "border-lime/25 bg-lime/10 text-lime" : undefined
                }
              >
                {isVerified ? "Verified" : "Saved"}
              </Badge>
            )}
          </div>
          <div className="mt-5 flex items-start gap-3" aria-live="polite">
            {testConnection.isPending ? (
              <Loader2 className="text-violet mt-0.5 size-5 shrink-0 animate-spin" />
            ) : isVerified ? (
              <CircleCheck className="text-lime mt-0.5 size-5 shrink-0" />
            ) : visibleFailure ? (
              <CircleAlert className="mt-0.5 size-5 shrink-0 text-red-700 dark:text-red-300" />
            ) : (
              <PlugZap className="text-mist mt-0.5 size-5 shrink-0" />
            )}
            <div className="min-w-0">
              <p className="text-lg font-semibold tracking-tight sm:text-xl">
                {testConnection.isPending
                  ? "Checking provider access…"
                  : isVerified
                    ? "Connection verified"
                    : visibleFailure
                      ? "Connection failed"
                      : savedConfiguration
                        ? "Test required to save changes"
                        : "No provider connected"}
              </p>
              <p
                className={`mt-1 text-xs leading-5 ${
                  visibleFailure
                    ? "text-red-700 dark:text-red-300"
                    : "text-mist"
                }`}
              >
                {testConnection.isPending
                  ? "Checking authentication and confirming that the selected model is available."
                  : isVerified
                    ? verification.modelVerified
                      ? `Authenticated and found the selected model in ${verification.latencyMs.toLocaleString()} ms.`
                      : `Authenticated and reached the provider in ${verification.latencyMs.toLocaleString()} ms. The deployment name will be used for model requests.`
                    : visibleFailure?.message ||
                      (savedConfiguration
                        ? `${savedPresetLabel} is saved. Test the current settings before saving again.`
                        : "Choose a provider below, then test the connection.")}
              </p>
            </div>
          </div>
          {savedConfiguration && (
            <dl className="mt-5 grid gap-3 text-xs sm:grid-cols-2">
              <div className="bg-surface-subtle min-w-0 rounded-xl border border-line px-3 py-2.5">
                <dt className="text-fog">Endpoint</dt>
                <dd className="text-cloud mt-1 truncate font-mono">
                  {savedConfiguration.baseUrl || "Not set"}
                </dd>
              </div>
              <div className="bg-surface-subtle min-w-0 rounded-xl border border-line px-3 py-2.5">
                <dt className="text-fog">Credentials</dt>
                <dd className="text-cloud mt-1">
                  {savedConfiguration.hasApiKey
                    ? "API key stored"
                    : "No API key stored"}
                  {savedConfiguration.hasHeaders ? " · headers stored" : ""}
                </dd>
              </div>
            </dl>
          )}
        </section>

        <AiPreferencesForm
          values={preferences.values}
          onValuesChange={preferences.setValues}
          deepReviewAvailable={deepReviewAvailable}
          deployment={localPreferenceDeployment}
          persistence={{ kind: "with-provider", pending: save.isPending }}
        />
      </div>

      <section
        aria-labelledby="ai-provider-heading"
        className="bg-surface/70 mt-4 overflow-hidden rounded-2xl border border-line"
      >
        <div className="border-b border-line px-5 py-5 sm:px-6">
          <h2 id="ai-provider-heading" className="text-base font-medium">
            Model provider
          </h2>
          <p className="text-mist mt-1 max-w-2xl text-xs leading-5">
            Connect a local model or your own hosted endpoint. Test the
            connection before ReviewDuck will use it.
          </p>
        </div>
        <div className="grid gap-5 px-5 py-5 sm:grid-cols-2 sm:gap-6 sm:px-6">
          <label className="grid content-start gap-2">
            <span className="text-cloud text-sm font-medium">Provider</span>
            <select
              value={preset}
              onChange={(event) => {
                const next = event.target.value as AiProviderPreset | "";
                if (!next) {
                  setPreset("");
                  setProvider("");
                  setBaseUrl("");
                  setModel("");
                  setApiKey("");
                  setHeaders("{}");
                  setClearApiKey(false);
                  setClearHeaders(false);
                  return;
                }
                const defaults = aiProviderPresetDefinition(next);
                setPreset(next);
                setProvider(next === "custom" ? "" : next);
                setBaseUrl(defaults.baseUrl);
                setModel("");
                setApiKey("");
                setHeaders("{}");
                setClearApiKey(false);
                setClearHeaders(false);
              }}
              className="bg-surface text-cloud focus:border-violet/40 h-11 rounded-xl border border-line px-3 text-sm outline-none"
            >
              <option value="">Select a provider</option>
              {Object.entries(aiProviderPresets).map(([value, item]) => (
                <option key={value} value={value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          {presetDefinition?.connectionHelp && (
            <p className="text-mist self-end text-xs leading-5 sm:col-span-2">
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
          {preset === "custom" && (
            <label className="grid content-start gap-2">
              <span className="text-cloud text-sm font-medium">
                Provider ID
              </span>
              <input
                value={provider}
                onChange={(event) => setProvider(event.target.value)}
                placeholder="my-provider"
                aria-invalid={Boolean(providerProblem) || undefined}
                aria-describedby="ai-provider-id-hint"
                className={cn(
                  "bg-surface text-cloud focus:border-violet/40 h-11 rounded-xl border border-line px-3 font-mono text-sm outline-none",
                  providerProblem && "border-red-500/50",
                )}
              />
              <span
                id="ai-provider-id-hint"
                className={cn(
                  "text-xs leading-5",
                  providerProblem
                    ? "text-red-700 dark:text-red-300"
                    : "text-fog",
                )}
              >
                {providerProblem ??
                  "Lowercase letters, digits, - and _, such as my-provider."}
              </span>
            </label>
          )}
          <label
            htmlFor="ai-provider-model"
            className="grid content-start gap-2"
          >
            <span className="text-cloud text-sm font-medium">Model</span>
            <input
              id="ai-provider-model"
              value={model}
              onChange={(event) => setModel(event.target.value)}
              placeholder={presetDefinition?.modelPlaceholder}
              className="bg-surface text-cloud focus:border-violet/40 h-11 rounded-xl border border-line px-3 font-mono text-sm outline-none"
            />
          </label>
          <label className="grid content-start gap-2">
            <span className="text-cloud text-sm font-medium">Base URL</span>
            <input
              type="url"
              inputMode="url"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              onBlur={() => setBaseUrlTouched(true)}
              placeholder={
                presetDefinition?.baseUrlPlaceholder ??
                "https://provider.example.com/v1"
              }
              aria-invalid={showBaseUrlProblem || undefined}
              aria-describedby={
                showBaseUrlProblem ? "ai-base-url-hint" : undefined
              }
              className={cn(
                "bg-surface text-cloud focus:border-violet/40 h-11 rounded-xl border border-line px-3 text-sm outline-none",
                showBaseUrlProblem && "border-red-500/50",
              )}
            />
            {showBaseUrlProblem && (
              <span
                id="ai-base-url-hint"
                className="text-xs leading-5 text-red-700 dark:text-red-300"
              >
                {baseUrlProblem}
              </span>
            )}
          </label>
          <label className="grid content-start gap-2">
            <span className="text-cloud flex flex-wrap items-center gap-2 text-sm font-medium">
              {presetDefinition?.apiKeyLabel ?? "API key"}
              {hasStoredApiKey && (
                <span className="text-lime text-xs font-normal">
                  A key is already stored
                </span>
              )}
            </span>
            <input
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(event) => {
                setApiKey(event.target.value);
                setClearApiKey(false);
              }}
              placeholder={
                hasStoredApiKey
                  ? "Leave blank to keep current key"
                  : presetDefinition?.apiKeyPlaceholder
              }
              className="bg-surface text-cloud focus:border-violet/40 h-11 rounded-xl border border-line px-3 font-mono text-sm outline-none"
            />
            {hasStoredApiKey && (
              <span className="text-mist flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={clearApiKey}
                  onChange={(event) => setClearApiKey(event.target.checked)}
                  className="accent-violet size-4"
                />
                Remove the stored key when saving
              </span>
            )}
          </label>
        </div>
        <details className="border-t border-line px-5 py-5 sm:px-6">
          <summary className="text-cloud cursor-pointer text-sm font-medium">
            Advanced headers
          </summary>
          <label className="mt-4 grid gap-2">
            <span className="text-mist text-xs leading-5">
              Optional JSON object of string headers. Leave {"{}"} to keep any
              encrypted headers already stored.
            </span>
            <textarea
              rows={4}
              spellCheck={false}
              value={headers}
              onChange={(event) => {
                setHeaders(event.target.value);
                setClearHeaders(false);
              }}
              placeholder={'{"api-key":"…","x-provider-version":"…"}'}
              className="bg-surface text-cloud focus:border-violet/40 rounded-xl border border-line px-3 py-3 font-mono text-xs outline-none"
            />
            {headersProblem && (
              <span className="text-xs text-red-700 dark:text-red-300">
                {headersProblem}
              </span>
            )}
            {hasStoredHeaders && (
              <span className="text-mist flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={clearHeaders}
                  onChange={(event) => setClearHeaders(event.target.checked)}
                  className="accent-violet size-4"
                />
                Remove the stored headers when saving
              </span>
            )}
          </label>
        </details>
        <div className="border-t border-line px-5 py-4 sm:flex sm:justify-end sm:gap-2 sm:px-6">
          <Button
            variant="secondary"
            className="w-full sm:w-auto"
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
            className="mt-2 w-full sm:mt-0 sm:w-auto"
            variant={isVerified ? "primary" : "secondary"}
            disabled={!canSave}
            onClick={() => save.mutate(byokInput())}
          >
            {save.isPending && <Loader2 className="size-4 animate-spin" />}
            Save & use model
          </Button>
        </div>
      </section>
      {initialConfiguration.canEditPrompts && <AiPromptEditor />}
    </PageContainer>
  );
}
