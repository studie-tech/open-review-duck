import { access, constants } from "node:fs/promises";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { managedAiModels } from "@/drizzle/schema";
import { env } from "~/env";
import { workflowUsesApplicationDatabase } from "~/lib/deployment";
import { db } from "~/server/db";
import { isLocalDeployment } from "~/server/deployment";
import { bounded } from "./bounded";
import { databaseReady } from "./database";
import { serviceChecks } from "./services";

export const dynamic = "force-dynamic";

/** Checks the application pool, schema, workflow store and managed AI catalog. */
async function databaseChecks() {
  const checks: Record<string, boolean> = {
    postgres: false,
    migrations: false,
    schema: false,
  };
  const workflowInPostgres = workflowUsesApplicationDatabase(
    process.env.WORKFLOW_TARGET_WORLD,
  );
  if (workflowInPostgres || isLocalDeployment())
    checks.workflow = !workflowInPostgres;
  if (!isLocalDeployment()) checks.catalog = false;
  try {
    await db.execute(sql`select 1`);
    checks.postgres = true;
    Object.assign(checks, await databaseReady(db));
    if (workflowInPostgres) {
      const result = await db.execute<{ exists: boolean }>(
        sql`select to_regclass('workflow.workflow_runs') is not null as exists`,
      );
      checks.workflow = result.rows[0]?.exists === true;
    }
    if (!isLocalDeployment() && env.OPENROUTER_MODEL_ALLOWLIST) {
      const model = await db.query.managedAiModels.findFirst({
        columns: { supportsTools: true },
        where: eq(managedAiModels.modelId, env.OPENROUTER_MODEL_ALLOWLIST),
      });
      checks.catalog = model?.supportsTools === true;
    }
  } catch {
    // The failed check and any dependent checks stay false. Never expose driver errors.
  }
  return checks;
}

/** Reports readiness without making the local appliance depend on hosted services. */
export async function GET() {
  const [database, services] = await Promise.all([
    bounded(databaseChecks(), {
      postgres: false,
      migrations: false,
      schema: false,
    }),
    isLocalDeployment() ? {} : serviceChecks(),
  ]);
  const checks: Record<string, boolean> = {
    application: true,
    ...database,
    ...services,
  };
  if (isLocalDeployment()) {
    checks.storage = await bounded(
      access(path.join(env.LOCAL_DATA_DIR, "objects"), constants.W_OK).then(
        () => true,
      ),
      false,
    );
  }
  const healthy = Object.values(checks).every(Boolean);
  return NextResponse.json(
    { healthy, checks },
    {
      status: healthy ? 200 : 503,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
