import { existsSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { AnalysisResult, SourceFile } from "~/server/analysis/types";
import { type PackedAnalysis, unpackAnalysis } from "./analysis-transfer";
import { repositoryAnalysis } from "./repository-analysis";

/**
 * The bundled entry of the analysis thread, written by
 * scripts/build-analysis-worker.mjs and traced into the deployment the way
 * the Tree-sitter grammars are. Turbopack must not resolve the path: as a
 * pattern it also matches scripts/build-analysis-worker.mjs and would bundle
 * esbuild into every page that reaches this module.
 */
export const ANALYSIS_WORKER_PATH = join(
  /* turbopackIgnore: true */ process.cwd(),
  "dist",
  "analysis-worker.mjs",
);

/** An analysis thread that ended without producing an analysis. */
export class RepositoryAnalysisWorkerError extends Error {
  /** Describes how the analysis thread ended. */
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RepositoryAnalysisWorkerError";
  }
}

/** Reports whether an error is a worker stopped at its heap limit. */
function isWorkerOutOfMemory(error: unknown) {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "ERR_WORKER_OUT_OF_MEMORY"
  );
}

/**
 * Analyzes a repository tree on a thread of its own and ends the thread.
 *
 * Parsing grows Tree-sitter's WebAssembly memory, which never shrinks, and
 * leaves compiled grammar code and the analysis's own garbage behind. All of
 * it belongs to the thread and is released with it, so the stages after
 * analysis start from what the result itself needs. The calling thread stays
 * free to renew its queue claim while the tree is analyzed.
 */
export function analyzeRepositoryInWorker(
  files: SourceFile[],
  workerPath: string | URL = ANALYSIS_WORKER_PATH,
) {
  return new Promise<AnalysisResult>((resolve, reject) => {
    let settled = false;
    const worker = new Worker(workerPath, { workerData: { files } });
    /** Settles once, after the thread and its memory are gone. */
    const settle = (outcome: () => AnalysisResult) => {
      if (settled) return;
      settled = true;
      worker.terminate().then(
        () => {
          try {
            resolve(outcome());
          } catch (error) {
            reject(error);
          }
        },
        (error: unknown) => reject(error),
      );
    };
    worker.once("message", (packed: PackedAnalysis) =>
      settle(() => unpackAnalysis(files, packed)),
    );
    worker.once("error", (error) =>
      settle(() => {
        if (isWorkerOutOfMemory(error)) {
          throw new RepositoryAnalysisWorkerError(
            "Repository analysis needed more memory than it may use",
            { cause: error },
          );
        }
        throw error;
      }),
    );
    worker.once("exit", (code) =>
      settle(() => {
        throw new RepositoryAnalysisWorkerError(
          `Repository analysis stopped before finishing (exit code ${code})`,
        );
      }),
    );
  });
}

/**
 * Analyzes a repository tree, on its own thread in production.
 *
 * Development and tests analyze in place, where the source they run is the
 * source being edited. A production deployment without the bundled thread
 * also analyzes in place and reports the missing bundle, so small trees keep
 * synchronizing while the deployment is repaired.
 */
export function analyzeRepository(files: SourceFile[]) {
  if (process.env.NODE_ENV !== "production") return repositoryAnalysis(files);
  if (!existsSync(ANALYSIS_WORKER_PATH)) {
    console.error(
      `Repository analysis worker not found at ${ANALYSIS_WORKER_PATH}; analyzing in place`,
    );
    return repositoryAnalysis(files);
  }
  return analyzeRepositoryInWorker(files);
}
