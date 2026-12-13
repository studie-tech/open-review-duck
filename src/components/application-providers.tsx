import { ClerkProvider } from "@clerk/nextjs";
import { headers } from "next/headers";

import { SIGN_IN_PATH, SIGN_UP_PATH } from "~/lib/application-routes";
import { isLocalDeployment } from "~/server/deployment";
import { TRPCReactProvider } from "~/trpc/react";

/**
 * Loads Clerk's browser client for hosted pages that sign people in or show
 * account controls.
 *
 * Public pages render outside this provider, so anonymous visitors never
 * download Clerk's scripts.
 */
export async function HostedAuthProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <ClerkProvider
      dynamic
      nonce={nonce}
      signInUrl={SIGN_IN_PATH}
      signUpUrl={SIGN_UP_PATH}
      appearance={{
        variables: {
          colorPrimary: "var(--app-accent)",
          colorBackground: "var(--app-surface)",
          colorForeground: "var(--app-text)",
          colorMutedForeground: "var(--app-text-muted)",
          borderRadius: "0.75rem",
        },
      }}
    >
      {children}
    </ClerkProvider>
  );
}

/** Provides authentication and the tRPC client to authenticated application pages. */
export function ApplicationProviders({
  children,
}: {
  children: React.ReactNode;
}) {
  if (isLocalDeployment()) {
    return <TRPCReactProvider localMode>{children}</TRPCReactProvider>;
  }
  return (
    <HostedAuthProvider>
      <TRPCReactProvider localMode={false}>{children}</TRPCReactProvider>
    </HostedAuthProvider>
  );
}
