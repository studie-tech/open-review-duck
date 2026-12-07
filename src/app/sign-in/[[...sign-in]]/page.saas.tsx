import { SignIn } from "@clerk/nextjs";
import type { Metadata } from "next";
import Link from "next/link";

import { BrandMark } from "~/components/brand-mark";
import { ThemeToggle } from "~/components/theme-toggle";

export const metadata: Metadata = {
  title: "Sign in",
  robots: { index: false, follow: false },
};

/** Renders the sign in page interface. */
export default function SignInPage() {
  return (
    <main className="bg-ink relative grid min-h-screen place-items-center overflow-hidden p-5">
      <div className="studio-glow pointer-events-none absolute inset-0" />
      <Link
        href="/"
        className="absolute top-6 left-6 z-10 flex items-center gap-3 font-semibold"
      >
        <BrandMark className="size-10" />
        ReviewDuck.ai
      </Link>
      <ThemeToggle className="absolute top-6 right-6 z-10" />
      <div className="relative z-[1]">
        <SignIn signUpUrl="/sign-up" fallbackRedirectUrl="/dashboard" />
      </div>
    </main>
  );
}
