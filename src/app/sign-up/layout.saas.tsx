import { HostedAuthProvider } from "~/components/application-providers";

/** Loads Clerk's browser client for the hosted account page. */
export default function AccountLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <HostedAuthProvider>{children}</HostedAuthProvider>;
}
