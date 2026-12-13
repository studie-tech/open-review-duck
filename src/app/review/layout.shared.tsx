import { ApplicationProviders } from "~/components/application-providers";

/** Provides authentication and data clients to the review workspace and import pages. */
export default function ReviewLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <ApplicationProviders>{children}</ApplicationProviders>;
}
