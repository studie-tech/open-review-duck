import "~/styles/globals.css";

import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono, Newsreader } from "next/font/google";
import { cookies, headers } from "next/headers";

import { AppToaster } from "~/components/app-toaster";
import { NavigationProgressProvider } from "~/components/navigation-progress";
import { ThemePreferenceScript } from "~/components/theme-preference-script";
import { APPLE_TOUCH_ICON, SOCIAL_IMAGE } from "~/lib/brand-image";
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
    apple: APPLE_TOUCH_ICON,
  },
  openGraph: {
    type: "website",
    url: SITE_URL,
    siteName: "ReviewDuck",
    title: "ReviewDuck.ai",
    description: siteDescription,
    images: [SOCIAL_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: "ReviewDuck.ai",
    description: siteDescription,
    images: [SOCIAL_IMAGE],
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f3e4ca" },
    { media: "(prefers-color-scheme: dark)", color: "#0b0f0d" },
  ],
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
