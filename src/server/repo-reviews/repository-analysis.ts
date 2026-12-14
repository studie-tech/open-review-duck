import { yieldToEventLoop } from "~/server/analysis/cooperative";
import {
  analyzeFiles,
  extractFileAnalysis,
  extractFileImports,
} from "~/server/analysis/engine";
import { sha256 } from "~/server/analysis/hash";
import { languageAdapterForFile } from "~/server/analysis/parsers";
import {
  type TreeSitterLanguage,
  withPreparedTreeSitterLanguages,
} from "~/server/analysis/tree-sitter";
import type { SourceFile } from "~/server/analysis/types";

/**
 * How many files are parsed, or units hashed, between two yields to the event
 * loop. A whole branch analyzed in one synchronous call keeps the invocation
 * from renewing its queue message for minutes; the platform then redelivers
 * the step to a second attempt while the first is still running.
 */
const ANALYSIS_BATCH_SIZE = 50;
const HASH_BATCH_SIZE = 2_000;

/**
 * Analyzes a full tree with repository-stable semantic identity.
 *
 * File-local extraction runs in bounded batches, and only the revision-wide
 * linking that needs every file at once runs in one piece.
 *
 * PR analysis includes change type in semantic identity. A living repository
 * snapshot instead keeps identity stable across its initial "added" capture
 * and later "modified" captures, while still invalidating changed source. The
 * hash is written onto the analyzed units rather than onto copies, so a large
 * tree is not held twice while it is stored and published.
 */
export async function repositoryAnalysis(files: SourceFile[]) {
  return withPreparedTreeSitterLanguages(
    files
      .map((file) => languageAdapterForFile(file)?.language)
      .filter((language): language is TreeSitterLanguage =>
        Boolean(language && language !== "text"),
      ),
    async () => {
      const extracted = new Map<
        string,
        ReturnType<typeof extractFileAnalysis>
      >();
      const imports = new Map<string, ReturnType<typeof extractFileImports>>();
      for (
        let offset = 0;
        offset < files.length;
        offset += ANALYSIS_BATCH_SIZE
      ) {
        for (const file of files.slice(offset, offset + ANALYSIS_BATCH_SIZE)) {
          extracted.set(file.path, extractFileAnalysis(file));
          imports.set(file.path, extractFileImports(file));
        }
        await yieldToEventLoop();
      }
      const analysis = analyzeFiles(files, undefined, extracted, imports);
      extracted.clear();
      imports.clear();
      for (
        let offset = 0;
        offset < analysis.units.length;
        offset += HASH_BATCH_SIZE
      ) {
        await yieldToEventLoop();
        for (const unit of analysis.units.slice(
          offset,
          offset + HASH_BATCH_SIZE,
        )) {
          unit.semanticHash = sha256(
            `${unit.language}\0${unit.kind}\0${unit.signature ?? ""}\0${unit.source}`,
          );
        }
      }
      return analysis;
    },
  );
}
