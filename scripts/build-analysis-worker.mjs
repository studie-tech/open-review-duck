import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));

// The repository analysis thread runs outside the Next.js bundle, so its
// entry is bundled here into one self-contained module, Tree-sitter's runtime
// included. Server-only modules resolve the way they do in a server bundle.
await build({
  absWorkingDir: repositoryRoot,
  entryPoints: ["src/server/repo-reviews/analysis-worker.ts"],
  outfile: join("dist", "analysis-worker.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  conditions: ["react-server"],
  tsconfig: "tsconfig.json",
  legalComments: "none",
  logLevel: "warning",
});
process.stdout.write("Bundled the repository analysis worker.\n");
