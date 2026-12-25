import "server-only";

import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { and, eq, inArray, lt } from "drizzle-orm";
import { scanReports } from "@/drizzle/schema";
import {
  compareScanResults,
  type ScanReport,
  type ScanResult,
} from "~/lib/scan-result";
import type { db as database } from "~/server/db";
import { providerForConnection } from "~/server/providers/credentials";
import { openVaultSecret, sealVaultSecret } from "~/server/security/vault";
import { latestPublishedSnapshot } from "~/server/sync/snapshot-versions";
import { providerScopeForPullRequest } from "./provider-thread";
import { loadSnapshotUnits, type ReviewUnitRow } from "./snapshot-units";

type Database = typeof database;

const compress = promisify(gzip);
const decompress = promisify(gunzip);

/** How long an uploaded report is kept. */
const REPORT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
/** Results shown on one pull request, the weightiest first. */
const SHOWN_RESULTS = 200;
const PRUNED_AT_ONCE = 500;

/** Names the vault entry that seals the results of one report. */
function reportSecret(workspaceId: string, recordId: string) {
  return { workspaceId, recordId, provider: "scan-report" };
}

/** Stores what scanners reported about a revision, replacing earlier runs. */
export async function saveScanReports(
  db: Database,
  input: {
    commitSha: string;
    reports: readonly ScanReport[];
    repositoryId: string;
    workspaceId: string;
  },
) {
  const { commitSha, repositoryId, workspaceId } = input;
  const reports = new Map<string, ScanReport>();
  for (const report of input.reports) {
    const key = JSON.stringify([report.tool, report.category]);
    const { results = [] } = reports.get(key) ?? {};
    reports.set(key, { ...report, results: [...results, ...report.results] });
  }
  const rows = await Promise.all(
    [...reports.values()].map(async ({ category, results, tool }) => {
      const id = randomUUID();
      const content = await compress(JSON.stringify(results));
      return {
        id,
        category,
        commitSha,
        repositoryId,
        tool,
        workspaceId,
        encryptedResults: await sealVaultSecret(
          reportSecret(workspaceId, id),
          content.toString("base64"),
        ),
      };
    }),
  );
  await db.transaction(async (tx) => {
    for (const row of rows) {
      const { encryptedResults, id } = row;
      await tx
        .insert(scanReports)
        .values(row)
        .onConflictDoUpdate({
          target: [
            scanReports.repositoryId,
            scanReports.commitSha,
            scanReports.tool,
            scanReports.category,
          ],
          // The results are sealed under the id they were stored with.
          set: { encryptedResults, id, createdAt: new Date() },
        });
    }
  });
}

/** Deletes one bounded batch of reports that are past their lifetime. */
export async function pruneExpiredScanReports(db: Database) {
  const expired = await db
    .select({ id: scanReports.id })
    .from(scanReports)
    .where(lt(scanReports.createdAt, new Date(Date.now() - REPORT_LIFETIME_MS)))
    .limit(PRUNED_AT_ONCE);
  if (expired.length > 0) {
    await db.delete(scanReports).where(
      inArray(
        scanReports.id,
        expired.map(({ id }) => id),
      ),
    );
  }
  return expired.length;
}

/** Opens the reports uploaded for one revision. */
async function uploadedReports(
  db: Database,
  repositoryId: string,
  commitSha: string,
): Promise<ScanReport[]> {
  const rows = await db
    .select()
    .from(scanReports)
    .where(
      and(
        eq(scanReports.repositoryId, repositoryId),
        eq(scanReports.commitSha, commitSha),
      ),
    );
  return Promise.all(
    rows.map(async ({ category, encryptedResults, id, tool, workspaceId }) => {
      const content = await decompress(
        Buffer.from(
          await openVaultSecret(
            reportSecret(workspaceId, id),
            encryptedResults,
          ),
          "base64",
        ),
      );
      return {
        category,
        tool,
        results: JSON.parse(content.toString()) as ScanResult[],
      };
    }),
  );
}

/** The parts of a unit that say which lines belong to it. */
type UnitLines = Pick<
  ReviewUnitRow,
  "endLine" | "id" | "path" | "relatedRanges" | "startLine"
>;

/** Reports whether a line belongs to a unit. */
function holdsLine(unit: UnitLines, line: number) {
  const ranges = unit.relatedRanges?.length ? unit.relatedRanges : [unit];
  return ranges.some(
    ({ endLine, startLine }) =>
      startLine !== undefined &&
      endLine !== undefined &&
      startLine <= line &&
      line <= endLine,
  );
}

/** A result on code a pull request changes. */
export interface UnitScanResult extends ScanResult {
  id: string;
  tool: string;
  unitId: string;
}

/**
 * Keeps the results on the units a pull request changes, each one once.
 *
 * A scanner that only knew where the repository was checked out names files by
 * their absolute path, which ends in the path the repository has for them.
 */
export function resultsOnUnits(
  reports: readonly ScanReport[],
  units: readonly UnitLines[],
): UnitScanResult[] {
  const byPath = new Map<string, UnitLines[]>();
  for (const unit of units) {
    byPath.set(unit.path, [...(byPath.get(unit.path) ?? []), unit]);
  }
  const paths = [...byPath.keys()].sort((a, b) => b.length - a.length);
  /** Finds the changed file a scanner means. */
  const changedPath = (path: string) =>
    byPath.has(path)
      ? path
      : /^(?:\/|[a-z]:\/)/i.test(path)
        ? paths.find((changed) => path.endsWith(`/${changed}`))
        : undefined;
  const found = new Map<string, UnitScanResult>();
  for (const { results, tool } of reports) {
    for (const result of results) {
      const path = changedPath(result.path);
      const unit =
        path && byPath.get(path)?.find((held) => holdsLine(held, result.line));
      if (!unit) continue;
      // CI can show what it also uploads, under the name of its own job.
      const id = JSON.stringify([unit.path, result.line, result.message]);
      if (found.has(id)) continue;
      found.set(id, {
        ...result,
        id: `${found.size}`,
        path: unit.path,
        tool,
        unitId: unit.id,
      });
    }
  }
  return [...found.values()].sort(compareScanResults);
}

/** Reads what the CI of a pull request shows on lines of its newest revision. */
async function annotatedReports(
  db: Database,
  scope: Awaited<ReturnType<typeof providerScopeForPullRequest>>,
  headSha: string,
): Promise<ScanReport[]> {
  try {
    const provider = await providerForConnection(db, scope.connection);
    return (
      (await provider.listCheckAnnotations?.(
        scope.repositoryExternalId,
        headSha,
      )) ?? []
    );
  } catch (cause) {
    // Uploaded reports are worth showing without them.
    console.error("Check annotations could not be read", cause);
    return [];
  }
}

/**
 * Reads what linters and scanners say about the code a pull request changes:
 * the reports uploaded for its newest revision, and what its CI marked there.
 */
export async function scanResultsForPullRequest(
  db: Database,
  { pullRequestId, userId }: { pullRequestId: string; userId: string },
) {
  const [scope, snapshot] = await Promise.all([
    providerScopeForPullRequest(db, userId, pullRequestId),
    latestPublishedSnapshot(db, pullRequestId),
  ]);
  if (!snapshot) return { results: [], tools: [], total: 0 };
  const [uploaded, annotated, units] = await Promise.all([
    uploadedReports(db, scope.repositoryId, snapshot.headSha),
    annotatedReports(db, scope, snapshot.headSha),
    loadSnapshotUnits(
      db,
      { snapshotId: snapshot.id },
      {
        columns: {
          endLine: true,
          id: true,
          path: true,
          relatedRanges: true,
          startLine: true,
        },
        include: "reviewable",
      },
    ),
  ]);
  const results = resultsOnUnits([...uploaded, ...annotated], units);
  return {
    results: results.slice(0, SHOWN_RESULTS),
    /** The scanners that uploaded a report, whatever it says. */
    tools: [...new Set(uploaded.map(({ tool }) => tool))].sort(),
    total: results.length,
  };
}
