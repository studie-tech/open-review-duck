import { describe, expect, it } from "vitest";
import {
  AI_PROVIDER_REQUIRED_MESSAGE,
  aiAvailability,
  isAiSetupError,
} from "./ai-availability";

describe("aiAvailability", () => {
  it("waits for the configuration before deciding", () => {
    expect(aiAvailability(undefined)).toBe("loading");
  });

  it("respects AI switched off even when a provider is ready", () => {
    expect(aiAvailability({ mode: "off", ready: true })).toBe("off");
  });

  it("asks for setup when AI is on but no provider can serve it", () => {
    expect(aiAvailability({ mode: "on_demand", ready: false })).toBe(
      "unconfigured",
    );
  });

  it("is ready when AI is on and a provider serves the selected model", () => {
    expect(aiAvailability({ mode: "automatic", ready: true })).toBe("ready");
  });
});

describe("isAiSetupError", () => {
  it("recognises the refusal the server sends without a provider", () => {
    expect(isAiSetupError(AI_PROVIDER_REQUIRED_MESSAGE)).toBe(true);
    expect(isAiSetupError("Daily managed AI request limit reached")).toBe(
      false,
    );
  });
});
