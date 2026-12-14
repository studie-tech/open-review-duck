import type { Metadata } from "next";
import { readEvaluationLocation } from "~/components/evaluations/evaluation-model";
import { Evaluations } from "~/components/evaluations/evaluations";
import { protectApplicationRoute } from "~/server/auth";
import { api } from "~/trpc/server";

export const metadata: Metadata = { title: "Evaluations" };

/** Gates the evaluation workspace before any dataset or prompt is loaded. */
export default async function EvaluationsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await protectApplicationRoute();
  const access = await api.evaluations.access();
  if (!access.allowed)
    return (
      <div className="p-10">
        <h1 className="text-cloud text-2xl font-semibold">
          Administrator access required
        </h1>
        <p className="text-mist mt-3">
          Evaluation datasets are available to platform administrators on SaaS
          and everyone in local installations.
        </p>
      </div>
    );
  const params = await searchParams;
  const finding = Array.isArray(params.finding)
    ? params.finding[0]
    : params.finding;
  return (
    <Evaluations findingId={finding} initial={readEvaluationLocation(params)} />
  );
}
