import { parentPort, workerData } from "node:worker_threads";
import type { SourceFile } from "~/server/analysis/types";
import { packAnalysis } from "./analysis-transfer";
import { repositoryAnalysis } from "./repository-analysis";

// The entry of the thread that analyzes one repository tree. It is bundled on
// its own by scripts/build-analysis-worker.mjs and started by
// isolated-analysis.ts; nothing imports it.
const { files } = workerData as { files: SourceFile[] };
parentPort?.postMessage(packAnalysis(files, await repositoryAnalysis(files)));
