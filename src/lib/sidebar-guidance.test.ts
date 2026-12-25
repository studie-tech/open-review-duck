import { describe, expect, it } from "vitest";
import { sidebarGuidance } from "./sidebar-guidance";

describe("sidebar guidance", () => {
  it("starts by guiding a new user to code providers", () => {
    expect(
      sidebarGuidance({
        administrator: true,
        hasProviderConnection: false,
        hasAiConfiguration: true,
        reviewedToday: false,
        currentStreak: 0,
        localMode: false,
      }),
    ).toMatchObject({
      kind: "provider",
      eyebrow: "Get started",
      href: "/settings/providers",
    });
  });

  it("counts the AI setup step only in a local installation", () => {
    expect(
      sidebarGuidance({
        administrator: true,
        hasProviderConnection: false,
        hasAiConfiguration: false,
        reviewedToday: false,
        currentStreak: 0,
        localMode: true,
      }),
    ).toMatchObject({ kind: "provider", eyebrow: "Get started · 1 of 2" });
  });

  it("guides connected users to AI configuration next", () => {
    expect(
      sidebarGuidance({
        administrator: true,
        hasProviderConnection: true,
        hasAiConfiguration: false,
        reviewedToday: false,
        currentStreak: 0,
        localMode: false,
      }),
    ).toMatchObject({ kind: "ai", href: "/settings/ai" });
  });

  it("does not advertise account-free AI in a local workspace", () => {
    expect(
      sidebarGuidance({
        administrator: true,
        hasProviderConnection: true,
        hasAiConfiguration: false,
        reviewedToday: false,
        currentStreak: 0,
        localMode: true,
      }),
    ).toMatchObject({
      description: "Connect a local model or add your own provider key.",
    });
  });

  it("guides local users to a provider connection", () => {
    expect(
      sidebarGuidance({
        administrator: true,
        hasProviderConnection: false,
        hasAiConfiguration: false,
        reviewedToday: false,
        currentStreak: 0,
        localMode: true,
      }),
    ).toMatchObject({
      title: "Connect your code",
      action: "Connect provider",
    });
  });

  it("asks no setup of a member who cannot do it", () => {
    const member = {
      administrator: false,
      hasProviderConnection: false,
      hasAiConfiguration: false,
      reviewedToday: false,
      currentStreak: 0,
      localMode: false,
    };
    expect(sidebarGuidance(member)).toBeNull();
    expect(
      sidebarGuidance({ ...member, hasProviderConnection: true }),
    ).toMatchObject({ kind: "streak" });
  });

  it("shows streak guidance after onboarding", () => {
    expect(
      sidebarGuidance({
        administrator: true,
        hasProviderConnection: true,
        hasAiConfiguration: true,
        reviewedToday: false,
        currentStreak: 4,
        localMode: false,
      }),
    ).toMatchObject({
      kind: "streak",
      eyebrow: "Review streak · 4 days",
    });
  });

  it("hides after a review unit is signed off today", () => {
    expect(
      sidebarGuidance({
        administrator: true,
        hasProviderConnection: true,
        hasAiConfiguration: true,
        reviewedToday: true,
        currentStreak: 4,
        localMode: false,
      }),
    ).toBeNull();
  });
});
