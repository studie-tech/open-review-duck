import "server-only";

import { after } from "next/server";

/**
 * Runs work the caller need not wait for once its response has been sent.
 *
 * Outside a request, as in a workflow step, there is nothing to wait for and
 * the work starts at once. It has to handle its own failures.
 */
export function afterResponse(work: () => Promise<void>) {
  try {
    after(work);
  } catch {
    void work();
  }
}
