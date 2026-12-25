import { gunzipSync } from "node:zlib";
import { TRPCError } from "@trpc/server";
import { NextResponse } from "next/server";
import { readSarif } from "~/lib/sarif";
import { db } from "~/server/db";
import { boundedWebhookBody } from "~/server/providers/webhook-security";
import { saveScanReports } from "~/server/review/scan-results";
import { authorizeUploadToken } from "~/server/semantic/upload-credentials";

/** The largest request, which is what the hosting platform lets through. */
const MAXIMUM_REQUEST_BYTES = 4_000_000;
/** The largest file a compressed request can hold. */
const MAXIMUM_FILE_BYTES = 50_000_000;

/** Answers a refused upload in words a build log can show. */
function refusal(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

/** Reads the uploaded file, compressed or not, or nothing if it is no JSON. */
function parsedFile(body: Uint8Array): unknown {
  try {
    const compressed = body[0] === 0x1f && body[1] === 0x8b;
    const file = compressed
      ? gunzipSync(body, { maxOutputLength: MAXIMUM_FILE_BYTES })
      : body;
    return JSON.parse(new TextDecoder().decode(file).replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
}

/**
 * Stores what linters and scanners reported about one commit, as a SARIF file.
 *
 * The token says which repository it is about, and `commit` which revision.
 */
export async function POST(request: Request) {
  const token = /^Bearer\s+(\S+)$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  const commitSha = new URL(request.url).searchParams
    .get("commit")
    ?.toLowerCase();
  if (!token) return refusal(401, "Send the upload token as a bearer token.");
  if (!commitSha || !/^[a-f0-9]{40,64}$/.test(commitSha)) {
    return refusal(400, "Name the full commit hash in the commit parameter.");
  }
  let upload: Awaited<ReturnType<typeof authorizeUploadToken>>;
  try {
    upload = await authorizeUploadToken(db, token);
  } catch (cause) {
    if (cause instanceof TRPCError && cause.code === "TOO_MANY_REQUESTS") {
      return refusal(429, cause.message);
    }
    throw cause;
  }
  if (!upload) return refusal(401, "This upload token is not valid.");
  const body = await boundedWebhookBody(request, MAXIMUM_REQUEST_BYTES);
  if (!body) {
    return refusal(413, "The file is larger than 4 MB. Compress it with gzip.");
  }
  const reports = readSarif(parsedFile(body));
  if (!reports) {
    return refusal(
      400,
      "This is not a SARIF 2.1 file, or it holds more than 20 runs or 50 MB.",
    );
  }
  await saveScanReports(db, { ...upload, commitSha, reports });
  return NextResponse.json({
    reports: reports.map(({ results, tool }) => ({
      tool,
      results: results.length,
    })),
  });
}
