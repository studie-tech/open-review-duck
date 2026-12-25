import { NextResponse } from "next/server";
import { env } from "~/env";
import { db } from "~/server/db";
import { sendDueReviewDigests } from "~/server/digests/service";
import { hasBearerToken } from "~/server/security/bearer-token";

/** Sends the review digests that became due since the last hourly call. */
export async function POST(request: Request) {
  if (!hasBearerToken(request.headers.get("authorization"), env.CRON_SECRET)) {
    return new NextResponse(null, { status: 404 });
  }
  return NextResponse.json(
    await sendDueReviewDigests(db, { deadline: Date.now() + 60_000 }),
  );
}

export const GET = POST;
