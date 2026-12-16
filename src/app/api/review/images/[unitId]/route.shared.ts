import { NextResponse } from "next/server";
import {
  isPreviewableReviewImage,
  REVIEW_IMAGE_PREVIEW_MAXIMUM_BYTES,
  reviewImageMediaType,
} from "~/lib/review-images";
import { applicationAuth } from "~/server/auth";
import { db } from "~/server/db";
import { providerForConnection } from "~/server/providers/credentials";
import { resolveUnitsWithProviderForMember } from "~/server/review/snapshot-units";

export const dynamic = "force-dynamic";

/** Returns the image bytes for one authorized binary review unit. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ unitId: string }> },
) {
  const authentication = await applicationAuth();
  if (!authentication.userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { unitId } = await params;
  const [scope] = await resolveUnitsWithProviderForMember(
    db,
    authentication.userId,
    [unitId],
    ({ unit, snapshot, repository, connection }) => ({
      path: unit.path,
      changeType: unit.changeType,
      headSha: snapshot.headSha,
      baseSha: snapshot.baseSha,
      repositoryExternalId: repository.externalId,
      connection,
    }),
    { limit: 1 },
  );
  if (!scope?.connection || !isPreviewableReviewImage(scope.path)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const provider = await providerForConnection(db, scope.connection);
  const ref =
    scope.changeType === "deleted"
      ? provider.getPullRequestDiffBase
        ? await provider.getPullRequestDiffBase(
            scope.repositoryExternalId,
            scope.baseSha,
            scope.headSha,
          )
        : scope.baseSha
      : scope.headSha;
  const bytes = await provider.getFileBytes(
    scope.repositoryExternalId,
    scope.path,
    ref,
    REVIEW_IMAGE_PREVIEW_MAXIMUM_BYTES,
  );
  const mediaType = bytes ? reviewImageMediaType(scope.path, bytes) : undefined;
  if (!bytes || !mediaType) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return new NextResponse(Buffer.from(bytes), {
    headers: {
      "Cache-Control": "private, max-age=300",
      "Content-Type": mediaType,
    },
  });
}
