import "server-only";

import type { providerConnections } from "@/drizzle/schema";
import { mapWithLimit } from "~/lib/concurrency";
import {
  type ImportReference,
  importPathCandidates,
  isExternalImportSpecifier,
} from "~/lib/import-navigation";
import { isTestFile } from "~/lib/merge-risk";
import { repositoryFileUrl } from "~/lib/repository-file-url";
import { type UsageTarget, usageTarget } from "~/lib/usage-target";
import { languageAdapterForFile } from "~/server/analysis/adapters";
import { identifierLines } from "~/server/analysis/identifier-lines";
import { parseImportStatements } from "~/server/analysis/imports";
import { withPreparedTreeSitterLanguages } from "~/server/analysis/tree-sitter";
import type { db as database } from "~/server/db";
import { providerForConnection } from "~/server/providers/credentials";
import {
  ProviderError,
  type PullRequestProvider,
} from "~/server/providers/types";
import { projectImportMaps } from "~/server/review/project-import-maps";
import { loadSnapshotUnits } from "~/server/review/snapshot-units";
import {
  parsedSymbolFileFromSource,
  treeSitterLanguagesFor,
} from "~/server/review/symbol-peek";
import { hasExactScipIndex, readExactScipIndex } from "~/server/semantic";
import { scipReferencesTo } from "~/server/semantic/scip";

type Database = typeof database;

/** Files read to check one unit's usages. */
const MAXIMUM_FILES = 40;
const MAXIMUM_FILE_BYTES = 300_000;
const FILE_READS_AT_ONCE = 8;
/** Usages returned for one unit. */
const MAXIMUM_USAGES = 200;
/** Characters of a source line worth showing. */
const MAXIMUM_LINE_LENGTH = 200;

/** Languages in which a file can only use a declaration that it imports. */
const LANGUAGES_THAT_IMPORT_NAMES = new Set([
  "javascript",
  "typescript",
  "python",
]);

/** Formats whose words are prose, data or styling rather than uses of code. */
const FORMATS_WITHOUT_USES = new Set([
  "css",
  "html",
  "json",
  "latex",
  "markdown",
  "mdx",
  "scss",
  "text",
  "toml",
  "xml",
  "yaml",
]);

/** Whether code in this file could use a declaration from another one. */
function canUseCode(path: string) {
  const language = languageAdapterForFile({ path, content: "" })?.language;
  return language !== undefined && !FORMATS_WITHOUT_USES.has(language);
}

/** One line outside the pull request's changes that uses a unit. */
export interface UnitUsage {
  /** The declaration the line stands in. */
  caller?: string;
  /** Whether the line is known to mean this unit, not another of its name. */
  certain: boolean;
  isTest: boolean;
  line: number;
  path: string;
  text: string;
  url: string;
}

export type UnitUsages =
  | {
      kind: "found";
      /** False when more files matched than were read. */
      complete: boolean;
      usages: UnitUsage[];
    }
  | {
      kind: "unavailable";
      reason: "provider" | "rate_limited" | "unsupported";
    };

/** Whether an import brings in the target, or the class it is a member of. */
async function importsTarget(
  reference: ImportReference,
  target: UsageTarget,
  path: string,
  language: string,
  importMaps: () => ReturnType<typeof projectImportMaps>,
) {
  const exported = target.container ?? target.name;
  if (
    reference.kind === "named" &&
    reference.imported !== exported &&
    reference.imported !== "*"
  ) {
    return false;
  }
  if (reference.kind === "default" && reference.local !== exported) {
    return false;
  }
  if (
    importPathCandidates(path, reference.specifier, language).includes(
      target.path,
    )
  ) {
    return true;
  }
  if (reference.specifier.startsWith(".")) return false;
  return importPathCandidates(
    path,
    reference.specifier,
    language,
    await importMaps(),
  ).includes(target.path);
}

/**
 * Finds the lines of one file that use the target.
 *
 * An import that leads to the target's file settles what a name means. Without
 * one, a name that the file declares itself or takes from a package is another
 * thing, and in languages that import every name so is one it never imported.
 */
export async function usageLinesInFile(
  file: { path: string; source: string },
  target: UsageTarget,
  importMaps: () => ReturnType<typeof projectImportMaps>,
): Promise<{ certain: boolean; lines: number[] }> {
  const nothing = { certain: false, lines: [] };
  const language = languageAdapterForFile({
    path: file.path,
    content: file.source,
  })?.language;
  const [grammar] = treeSitterLanguagesFor(language);
  if (!language || !grammar) return nothing;
  const { declarations } = await parsedSymbolFileFromSource(
    file.path,
    file.source,
    language,
  );
  return withPreparedTreeSitterLanguages([grammar], async () => {
    const statements = parseImportStatements(file.source, language);
    const names = new Set([target.name]);
    let certain = file.path === target.path;
    if (!certain) {
      const exported = target.container ?? target.name;
      const references = statements.flatMap(({ references }) => references);
      for (const reference of references) {
        if (
          await importsTarget(
            reference,
            target,
            file.path,
            language,
            importMaps,
          )
        ) {
          certain = true;
          if (!target.container && reference.kind === "named") {
            names.add(reference.local);
          }
        }
      }
      if (!certain) {
        const imported = references.find(({ local }) => local === exported);
        const isAnotherThing = imported
          ? isExternalImportSpecifier(
              imported.specifier,
              language,
              await importMaps(),
            )
          : declarations.has(exported) ||
            (LANGUAGES_THAT_IMPORT_NAMES.has(language) &&
              (!target.container ||
                identifierLines(file.source, grammar, new Set([exported]))
                  .length === 0));
        if (isAnotherThing) return nothing;
      }
    }
    const lines = identifierLines(file.source, grammar, names);
    const outsideImports = lines.filter(
      (line) =>
        !statements.some(
          ({ startLine, endLine }) => line >= startLine && line <= endLine,
        ),
    );
    return {
      certain,
      lines: outsideImports.length > 0 ? outsideImports : lines,
    };
  });
}

/** Names the innermost declaration around a line. */
async function callersByLine(
  file: { path: string; source: string },
  lines: readonly number[],
) {
  const language = languageAdapterForFile({
    path: file.path,
    content: file.source,
  })?.language;
  if (!language) return new Map<number, string>();
  const { declarations } = await parsedSymbolFileFromSource(
    file.path,
    file.source,
    language,
  );
  const callers = new Map<number, string>();
  for (const line of lines) {
    const [innermost] = [...declarations.values()]
      .filter(({ startLine, endLine }) => startLine <= line && line <= endLine)
      .sort(
        (left, right) =>
          left.endLine - left.startLine - (right.endLine - right.startLine),
      );
    if (innermost) callers.set(line, innermost.name);
  }
  return callers;
}

/** Reads files at one revision, leaving out missing, binary and large ones. */
async function readFiles(
  provider: PullRequestProvider,
  repositoryExternalId: string,
  headSha: string,
  paths: readonly string[],
) {
  const files = provider.getFileContents
    ? await provider.getFileContents(
        repositoryExternalId,
        paths,
        headSha,
        MAXIMUM_FILE_BYTES,
      )
    : await mapWithLimit([...paths], FILE_READS_AT_ONCE, async (path) => ({
        path,
        content: await provider
          .getFileContent(
            repositoryExternalId,
            path,
            headSha,
            MAXIMUM_FILE_BYTES,
          )
          .catch((cause: unknown) => {
            if (cause instanceof ProviderError && cause.status === 404) {
              return undefined;
            }
            throw cause;
          }),
      }));
  return files.flatMap(({ path, content }) =>
    content === undefined ? [] : [{ path, source: content }],
  );
}

/** Providers whose code search can name the files that use a unit. */
const PROVIDERS_WITH_CODE_SEARCH = new Set(["bitbucket", "github", "gitlab"]);

/** The ones among them that search nothing but the default branch. */
const PROVIDERS_SEARCHING_DEFAULT_BRANCH = new Set(["bitbucket", "github"]);

/**
 * Says what can answer who uses the code of a revision: the semantic index
 * uploaded for it, the provider's code search, or nothing.
 */
export async function usageSource(
  db: Database,
  scope: {
    connection: Pick<typeof providerConnections.$inferSelect, "provider">;
    repositoryId: string;
  },
  commitSha: string,
): Promise<"index" | "none" | "search"> {
  if (
    await hasExactScipIndex(db, { commitSha, repositoryId: scope.repositoryId })
  ) {
    return "index";
  }
  return PROVIDERS_WITH_CODE_SEARCH.has(scope.connection.provider)
    ? "search"
    : "none";
}

/**
 * Finds the code outside a pull request's changes that uses one of its units.
 *
 * A semantic index uploaded for the revision answers exactly. Otherwise the
 * provider's code search names files that are then read at the revision and
 * checked. Code the pull request changes is left out, because the review
 * already relates changed units to each other.
 */
export async function findUnitUsages(
  db: Database,
  scope: {
    connection: typeof providerConnections.$inferSelect;
    repositoryExternalId: string;
    repositoryId: string;
    repositoryWebUrl: string;
    targetsDefaultBranch: boolean;
  },
  snapshot: { headSha: string; id: string },
  unit: {
    endLine: number;
    kind: string;
    name: string;
    path: string;
    startLine: number;
  },
): Promise<UnitUsages> {
  const target = usageTarget(unit);
  if (!target) return { kind: "unavailable", reason: "unsupported" };
  const index = await readExactScipIndex(db, {
    commitSha: snapshot.headSha,
    repositoryId: scope.repositoryId,
  });
  const references =
    index && scipReferencesTo(index, { ...unit, name: target.name });
  const provider = await providerForConnection(db, scope.connection);
  if (!references && !provider.searchCode) {
    return { kind: "unavailable", reason: "unsupported" };
  }
  try {
    const candidates = references
      ? { complete: true, paths: references.map(({ path }) => path) }
      : await provider.searchCode?.({
          repositoryExternalId: scope.repositoryExternalId,
          names: target.container
            ? [target.container, target.name]
            : [target.name],
          ref: snapshot.headSha,
        });
    const paths = [
      ...new Set([
        ...(references ? [] : [unit.path]),
        ...(candidates?.paths ?? []),
      ]),
    ].filter(canUseCode);
    const read = paths.slice(0, MAXIMUM_FILES);
    const [files, changed] = await Promise.all([
      readFiles(provider, scope.repositoryExternalId, snapshot.headSha, read),
      read.length > 0
        ? loadSnapshotUnits(
            db,
            { snapshotId: snapshot.id },
            {
              columns: {
                changeType: true,
                endLine: true,
                path: true,
                startLine: true,
              },
              excludeKinds: ["file"],
              order: "none",
              paths: read,
            },
          )
        : [],
    ]);
    const usages = await mapWithLimit(files, 4, async (file) => {
      const found = references
        ? {
            certain: true,
            lines: [
              ...new Set(
                references
                  .filter(({ path }) => path === file.path)
                  .map(({ line }) => line),
              ),
            ],
          }
        : await usageLinesInFile(file, target, () =>
            projectImportMaps(
              provider,
              scope.repositoryExternalId,
              snapshot.headSha,
              snapshot.id,
              file.path,
            ),
          );
      const lines = found.lines.filter(
        (line) =>
          !changed.some(
            ({ changeType, endLine, path, startLine }) =>
              changeType !== "deleted" &&
              path === file.path &&
              line >= startLine &&
              line <= endLine,
          ),
      );
      if (lines.length === 0) return [];
      const callers = await callersByLine(file, lines);
      const source = file.source.split("\n");
      return lines.map(
        (line): UnitUsage => ({
          caller: callers.get(line),
          certain: found.certain,
          isTest: isTestFile(file.path),
          line,
          path: file.path,
          text: (source[line - 1] ?? "").trim().slice(0, MAXIMUM_LINE_LENGTH),
          url: repositoryFileUrl({
            commitSha: snapshot.headSha,
            line,
            path: file.path,
            provider: scope.connection.provider,
            repositoryUrl: scope.repositoryWebUrl,
          }),
        }),
      );
    });
    const all = usages
      .flat()
      .sort(
        (left, right) =>
          Number(left.isTest) - Number(right.isTest) ||
          Number(right.certain) - Number(left.certain) ||
          left.path.localeCompare(right.path) ||
          left.line - right.line,
      );
    // Code that is only on another target branch cannot be found by a search
    // of the default branch.
    const searchedTarget =
      references !== undefined ||
      scope.targetsDefaultBranch ||
      !PROVIDERS_SEARCHING_DEFAULT_BRANCH.has(scope.connection.provider);
    return {
      kind: "found",
      complete:
        (candidates?.complete ?? false) &&
        searchedTarget &&
        paths.length <= MAXIMUM_FILES &&
        all.length <= MAXIMUM_USAGES,
      usages: all.slice(0, MAXIMUM_USAGES),
    };
  } catch (cause) {
    if (!(cause instanceof ProviderError)) throw cause;
    console.error("Usage lookup could not read from the provider", {
      message: cause.message,
      status: cause.status,
    });
    return {
      kind: "unavailable",
      reason: /rate limit/i.test(cause.message) ? "rate_limited" : "provider",
    };
  }
}
