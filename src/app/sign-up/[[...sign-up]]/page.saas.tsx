import { SignUp } from "@clerk/nextjs";
import type { Metadata } from "next";

import { HostedAccountPage } from "~/components/hosted-account-page";
import { SIGN_IN_PATH, WORKSPACE_PATH } from "~/lib/application-routes";

export const metadata: Metadata = {
  title: "Create an account",
  robots: { index: false, follow: false },
};

/** Renders the sign up page interface. */
export default function SignUpPage() {
  return (
    <HostedAccountPage
      title="Make code review feel like working it out together."
      loadingLabel="Loading sign-up"
    >
      <SignUp signInUrl={SIGN_IN_PATH} fallbackRedirectUrl={WORKSPACE_PATH} />
    </HostedAccountPage>
  );
}
