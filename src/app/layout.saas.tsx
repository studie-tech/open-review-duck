import "~/styles/globals.css";

import type { Metadata } from "next";
import { Geist, Geist_Mono, Newsreader } from "next/font/google";
import { cookies, headers } from "next/headers";

import { AppToaster } from "~/components/app-toaster";
import { NavigationProgressProvider } from "~/components/navigation-progress";
import { ThemePreferenceScript } from "~/components/theme-preference-script";
import { SITE_URL } from "~/lib/site";
import { THEME_COOKIE_NAME, themePreference } from "~/lib/theme-preference";
import { assertDeploymentConfigured } from "~/server/deployment";

const siteDescription =
  "Review pull requests from the foundations up, remember every sign-off, and focus only on what changed.";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  applicationName: "ReviewDuck",
  title: { default: "ReviewDuck.ai", template: "%s · ReviewDuck.ai" },
  description: siteDescription,
  icons: {
    icon: [{ url: "/reviewduck.svg", type: "image/svg+xml" }],
    shortcut: "/reviewduck.svg",
    apple: "/reviewduck.svg",
  },
  openGraph: {
    type: "website",
    url: SITE_URL,
    siteName: "ReviewDuck",
    title: "ReviewDuck.ai",
    description: siteDescription,
  },
};

const geist = Geist({
  subsets: ["latin"],
  variable: "--font-geist-sans",
});

const geistMono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-geist-mono",
});

const newsreader = Newsreader({
  subsets: ["latin"],
  style: ["normal", "italic"],
  variable: "--font-newsreader",
});

/** Renders the root layout interface. */
export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const savedTheme = themePreference(
    (await cookies()).get(THEME_COOKIE_NAME)?.value,
  );
  assertDeploymentConfigured();
  return (
    <html
      lang="en"
      data-scroll-behavior="smooth"
      className={`${geist.variable} ${geistMono.variable} ${newsreader.variable}${savedTheme === "dark" ? " dark" : ""}`}
      suppressHydrationWarning
    >
      <head>
        <ThemePreferenceScript nonce={nonce} />
      </head>
      <body className="bg-ink text-cloud antialiased">
        <NavigationProgressProvider>{children}</NavigationProgressProvider>
        <AppToaster />
      </body>
    </html>
  );
}
