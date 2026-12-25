export interface SidebarGuidanceState {
  /** Whether the viewer may set up the workspace; members can only review. */
  administrator: boolean;
  hasProviderConnection: boolean;
  hasAiConfiguration: boolean;
  reviewedToday: boolean;
  currentStreak: number;
  localMode: boolean;
}

export interface SidebarGuidanceCard {
  kind: "provider" | "ai" | "streak";
  eyebrow: string;
  title: string;
  description: string;
  action: string;
  href: string;
}

/** Chooses the next contextual onboarding prompt for the dashboard sidebar. */
export function sidebarGuidance(
  state: SidebarGuidanceState,
): SidebarGuidanceCard | null {
  if (!state.hasProviderConnection) {
    if (!state.administrator) return null;
    return {
      kind: "provider",
      // Only local installations have a second, AI setup step.
      eyebrow: state.localMode ? "Get started · 1 of 2" : "Get started",
      title: "Connect your code",
      description:
        "Add GitHub, GitLab, Azure DevOps, or Bitbucket to start reviewing.",
      action: "Connect provider",
      href: "/settings/providers",
    };
  }

  if (!state.hasAiConfiguration && state.administrator) {
    return {
      kind: "ai",
      eyebrow: "Get started · 2 of 2",
      title: "Configure AI assistance",
      description: state.localMode
        ? "Connect a local model or add your own provider key."
        : "Review your AI plan and assistance preferences.",
      action: "Set up AI",
      href: "/settings/ai",
    };
  }

  if (state.reviewedToday) return null;

  return {
    kind: "streak",
    eyebrow:
      state.currentStreak > 0
        ? `Review streak · ${state.currentStreak} ${state.currentStreak === 1 ? "day" : "days"}`
        : "Review streak",
    title:
      state.currentStreak > 0 ? "Keep your streak going" : "Start your streak",
    description:
      "Sign off one review unit today to build your review practice.",
    action: "Open reviews",
    href: "/pullrequests",
  };
}
