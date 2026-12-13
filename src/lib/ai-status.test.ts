import { describe, expect, it } from "vitest";
import { localAiStatus } from "./ai-status";

describe("localAiStatus", () => {
  it("treats a missing or disabled configuration as off", () => {
    expect(localAiStatus(null).state).toBe("off");
    expect(
      localAiStatus({ mode: "off", configuration: { useManagedModels: false } })
        .state,
    ).toBe("off");
  });

  it("asks for setup until a provider is configured", () => {
    expect(localAiStatus({ mode: "on_demand", configuration: null })).toEqual({
      state: "setup",
      label: "Setup",
      detail: "Connect your preferred model provider",
    });
  });

  it("distinguishes managed models from a local provider", () => {
    expect(
      localAiStatus({
        mode: "automatic",
        configuration: { useManagedModels: true },
      }).state,
    ).toBe("subscriber");
    expect(
      localAiStatus({
        mode: "on_demand",
        configuration: { useManagedModels: false },
      }).state,
    ).toBe("connected");
  });
});
