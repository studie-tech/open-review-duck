import { ApplicationProviders } from "~/components/application-providers";
import { protectApplicationRoute } from "~/server/auth";

/**
 * Protects the review workspace and import pages and provides their
 * authentication and data clients.
 *
 * The check runs here, outside the pages' loading boundaries, so a browser
 * whose session is no longer valid gets a real redirect instead of a streamed
 * page that redirects from the browser.
 */
export default async function ReviewLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await protectApplicationRoute();
  return <ApplicationProviders>{children}</ApplicationProviders>;
}
