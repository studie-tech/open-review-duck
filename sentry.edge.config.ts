import * as Sentry from "@sentry/nextjs";
import {
  redactSentryEvent,
  sentryDataCollection,
  tracesSampler,
} from "./src/lib/sentry-safety";

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.SENTRY_ENVIRONMENT,
  release: process.env.VERCEL_GIT_COMMIT_SHA,
  dataCollection: sentryDataCollection,
  tracesSampler,
  beforeSend: redactSentryEvent,
  beforeSendTransaction: redactSentryEvent,
  beforeSendSpan: redactSentryEvent,
  beforeBreadcrumb: redactSentryEvent,
});
