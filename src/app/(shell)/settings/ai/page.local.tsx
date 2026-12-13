import type { Metadata } from "next";
import { LocalAiSettings } from "~/components/settings/ai-settings.local";
import { protectApplicationRoute } from "~/server/auth";
import { api } from "~/trpc/server";

export const metadata: Metadata = { title: "AI assistant" };

/** Loads the local encrypted provider configuration. */
export default async function LocalAiSettingsPage() {
  await protectApplicationRoute();
  return (
    <LocalAiSettings initialConfiguration={await api.ai.configuration()} />
  );
}
