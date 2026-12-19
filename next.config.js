/**
 * Run `build` or `dev` with `SKIP_ENV_VALIDATION` to skip env validation. This is especially useful
 * for compilation-only CI builds.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { withSentryConfig } from "@sentry/nextjs/config";
import { withWorkflow } from "workflow/next";
import { env } from "./src/env.js";
import { validateDeploymentConfiguration } from "./src/server/deployment-validation.js";

if (
  !process.env.SKIP_ENV_VALIDATION &&
  (process.env.NODE_ENV === "production" || process.env.VERCEL === "1")
) {
  validateDeploymentConfiguration(env);
}

const deploymentMode =
  process.env.DEPLOYMENT_MODE === "local" ? "local" : "saas";
const WORKFLOW_MAX_DURATION_SECONDS = 1_800;
const WORKFLOW_FUNCTION_CONFIG = path.resolve(
  "src/app/.well-known/workflow/v1/config.json",
);

/** Raises generated Workflow functions to Vercel's supported Fluid ceiling. */
async function configureWorkflowDuration() {
  const generated = JSON.parse(
    await readFile(WORKFLOW_FUNCTION_CONFIG, "utf8"),
  );
  generated.workflows.maxDuration = WORKFLOW_MAX_DURATION_SECONDS;
  await writeFile(
    WORKFLOW_FUNCTION_CONFIG,
    `${JSON.stringify(generated, null, 2)}\n`,
  );
}

/** @type {import("next").NextConfig} */
const config = {
  agentRules: false,
  allowedDevOrigins: ["127.0.0.1"],
  experimental: {
    cpus: 4,
    useTypeScriptCli: true,
  },
  output: "standalone",
  outputFileTracingExcludes: {
    "/api/*": ["**/route_client-reference-manifest.js"],
    "/{robots.txt,sitemap.xml}": ["**/route_client-reference-manifest.js"],
  },
  outputFileTracingIncludes: {
    "/.well-known/workflow/v1/flow": [
      "./public/tree-sitter/**/*.wasm",
      "./dist/analysis-worker.mjs",
    ],
  },
  pageExtensions: [
    "shared.tsx",
    "shared.ts",
    `${deploymentMode}.tsx`,
    `${deploymentMode}.ts`,
    "js",
  ],
  productionBrowserSourceMaps: false,
  serverExternalPackages: ["web-tree-sitter"],
  async redirects() {
    return [
      {
        source: "/pull-requests",
        destination: "/pullrequests",
        permanent: true,
      },
    ];
  },
  async rewrites() {
    return [
      {
        source: "/github/complete",
        destination: "/api/integrations/github/callback",
      },
      {
        source: "/gitlab/complete",
        destination: "/api/integrations/gitlab/callback",
      },
    ];
  },
  turbopack: {
    resolveAlias: {
      "reviewduck-deployment-proxy": `./src/server/request-proxy.${deploymentMode}.ts`,
    },
  },
  webpack(webpackConfig) {
    webpackConfig.resolve.alias = {
      ...webpackConfig.resolve.alias,
      "~": path.resolve("src"),
      "@/drizzle": path.resolve("drizzle"),
      "reviewduck-deployment-proxy$": path.resolve(
        `src/server/request-proxy.${deploymentMode}.ts`,
      ),
    };
    if (deploymentMode === "local") {
      webpackConfig.resolve.alias = {
        ...webpackConfig.resolve.alias,
        "@clerk/nextjs$": false,
        "@clerk/nextjs/server$": false,
        "@sentry/nextjs$": false,
        "uploadthing/next$": false,
        "uploadthing/server$": false,
      };
    }
    return webpackConfig;
  },
  async headers() {
    return [
      {
        // The browser loader appends the prepared asset set's identifier to
        // every grammar URL it builds. A request that carries one therefore
        // names an exact byte sequence and can never go stale, while the
        // loader's own unversioned URL keeps revalidating.
        source: "/tree-sitter/:path*",
        has: [{ type: "query", key: "v" }],
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      {
        source: "/:path*",
        headers: [
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), payment=()",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000; includeSubDomains",
          },
        ],
      },
    ];
  },
};

const generatedWorkflowConfig = withWorkflow(config);
/**
 * Applies deployment-only Workflow route settings after code generation.
 *
 * @param {string} phase
 * @param {{ defaultConfig: import("next").NextConfig }} context
 */
const workflowConfig = async (phase, context) => {
  const nextConfig = await generatedWorkflowConfig(phase, context);
  if (phase === "phase-production-build") {
    await configureWorkflowDuration();
  }
  return nextConfig;
};

export default deploymentMode === "local"
  ? workflowConfig
  : withSentryConfig(workflowConfig, {
      authToken: process.env.SENTRY_AUTH_TOKEN,
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      silent: !process.env.CI,
      sourcemaps: { deleteSourcemapsAfterUpload: true },
      bundleSizeOptimizations: {
        excludeDebugStatements: true,
        excludeTracing: false,
      },
      telemetry: false,
    });
