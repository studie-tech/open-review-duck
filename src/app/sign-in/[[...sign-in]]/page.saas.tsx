import { SignIn } from "@clerk/nextjs";
import type { Metadata } from "next";

import { HostedAccountPage } from "~/components/hosted-account-page";
import { SIGN_UP_PATH, WORKSPACE_PATH } from "~/lib/application-routes";

export const metadata: Metadata = {
  title: "Sign in",
  robots: { index: false, follow: false },
};

/** Renders the sign in page interface. */
export default function SignInPage() {
  return (
    <HostedAccountPage
      title="Pick up your reviews where you left them."
      loadingLabel="Loading sign-in"
    >
      <SignIn signUpUrl={SIGN_UP_PATH} fallbackRedirectUrl={WORKSPACE_PATH} />
    </HostedAccountPage>
  );
}
