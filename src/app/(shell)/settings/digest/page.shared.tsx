import type { Metadata } from "next";
import { DigestSettings } from "~/components/settings/digest-settings";
import { protectApplicationRoute } from "~/server/auth";
import { isLocalDeployment } from "~/server/deployment";
import { api } from "~/trpc/server";

export const metadata: Metadata = { title: "Daily digest" };

/** Renders the settings of the reviewer's daily digest. */
export default async function DigestSettingsPage() {
  await protectApplicationRoute();
  const [digest, preview] = await Promise.all([
    api.digest.current(),
    api.digest.preview(),
  ]);
  return (
    <DigestSettings
      initialDigest={digest}
      initialPreview={preview}
      localMode={isLocalDeployment()}
    />
  );
}
