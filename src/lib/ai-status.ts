export type LocalAiState = "off" | "setup" | "subscriber" | "connected";

export interface LocalAiStatus {
  state: LocalAiState;
  label: string;
  detail: string;
}

/** Summarizes a local AI configuration for compact status displays. */
export function localAiStatus(
  configuration: {
    mode: string;
    configuration: { useManagedModels: boolean } | null;
  } | null,
): LocalAiStatus {
  if (!configuration || configuration.mode === "off") {
    return {
      state: "off",
      label: "Off",
      detail: "Enable when you want assistance",
    };
  }
  if (!configuration.configuration) {
    return {
      state: "setup",
      label: "Setup",
      detail: "Connect your preferred model provider",
    };
  }
  if (configuration.configuration.useManagedModels) {
    return {
      state: "subscriber",
      label: "Subscriber",
      detail: "Managed ZDR model with quota guardrails",
    };
  }
  return {
    state: "connected",
    label: "Connected",
    detail: "Using your local AI configuration",
  };
}
