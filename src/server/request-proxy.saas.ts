import { clerkMiddleware } from "@clerk/nextjs/server";
import { env } from "~/env";
import {
  isApplicationPath,
  SIGN_IN_PATH,
  SIGN_UP_PATH,
} from "~/lib/application-routes";
import {
  COMMENT_IMAGE_CSP_SOURCES,
  PRIVATE_SOURCE_CONNECT_ORIGIN,
} from "~/lib/content-security-policy";
import { sentryIngestOrigin } from "~/lib/sentry-safety";

const sentryOrigin = sentryIngestOrigin(env.NEXT_PUBLIC_SENTRY_DSN);

/**
 * Applies Clerk authentication and security headers to SaaS requests.
 *
 * Application pages are protected here, before rendering starts, so a
 * signed-out visitor receives a real redirect to the branded sign-in page
 * instead of a streamed page that redirects from the browser.
 */
export const deploymentProxy = clerkMiddleware(
  async (auth, request) => {
    if (isApplicationPath(request.nextUrl.pathname)) {
      await auth.protect();
    }
  },
  {
    signInUrl: SIGN_IN_PATH,
    signUpUrl: SIGN_UP_PATH,
    contentSecurityPolicy: {
      strict: true,
      directives: {
        "base-uri": ["'self'"],
        "connect-src": [
          "'self'",
          PRIVATE_SOURCE_CONNECT_ORIGIN,
          ...(sentryOrigin ? [sentryOrigin] : []),
        ],
        "frame-ancestors": ["'none'"],
        "img-src": [...COMMENT_IMAGE_CSP_SOURCES],
        "object-src": ["'none'"],
        "script-src": ["'wasm-unsafe-eval'"],
      },
    },
  },
);
