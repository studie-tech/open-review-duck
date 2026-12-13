/** The refusal every AI start returns while no usable provider is set up. */
export const AI_PROVIDER_REQUIRED_MESSAGE =
  "Configure a local AI provider before using AI";

export type AiAvailability = "loading" | "off" | "unconfigured" | "ready";

/**
 * Says whether AI can be used right now, and if not, why.
 *
 * `off` is the reviewer's own choice and only needs the controls disabled;
 * `unconfigured` means a start can only fail, so entry points should offer
 * setup instead of an action.
 */
export function aiAvailability(
  configuration: { mode: string; ready: boolean } | undefined,
): AiAvailability {
  if (!configuration) return "loading";
  if (configuration.mode === "off") return "off";
  return configuration.ready ? "ready" : "unconfigured";
}

/** Reports whether an AI failure is solved by setting up a provider. */
export function isAiSetupError(message: string) {
  return message === AI_PROVIDER_REQUIRED_MESSAGE;
}
