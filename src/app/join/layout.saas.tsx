import { ApplicationProviders } from "~/components/application-providers";
import { protectApplicationRoute } from "~/server/auth";

/** Protects invitation pages and provides their data client. */
export default async function JoinLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await protectApplicationRoute();
  return <ApplicationProviders>{children}</ApplicationProviders>;
}
