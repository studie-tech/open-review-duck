import {
  createCallerFactory,
  createTRPCRouter,
  publicProcedure,
} from "~/server/api/trpc";
import { agentRouter } from "./routers/agent";
import { aiRouter } from "./routers/ai";
import { checkRouter } from "./routers/check";
import { digestRouter } from "./routers/digest";
import { evaluationsRouter } from "./routers/evaluations";
import { findingRouter } from "./routers/finding";
import { mergeCheckRouter } from "./routers/merge-check";
import { providerRouter } from "./routers/provider";
import { repoReviewsRouter } from "./routers/repo-reviews";
import { reviewRouter } from "./routers/review";
import { scanRouter } from "./routers/scan";
import { teamRouter } from "./routers/team";
import { workspaceRouter } from "./routers/workspace";

/** The whole API of the application, one router per area. */
export const appRouter = createTRPCRouter({
  health: publicProcedure.query(() => ({ status: "ok" as const })),
  agent: agentRouter,
  ai: aiRouter,
  digest: digestRouter,
  evaluations: evaluationsRouter,
  check: checkRouter,
  finding: findingRouter,
  mergeCheck: mergeCheckRouter,
  provider: providerRouter,
  repoReviews: repoReviewsRouter,
  review: reviewRouter,
  scan: scanRouter,
  team: teamRouter,
  workspace: workspaceRouter,
});

// export type definition of API
export type AppRouter = typeof appRouter;

/** Server-side caller for the tRPC API. */
export const createCaller = createCallerFactory(appRouter);
