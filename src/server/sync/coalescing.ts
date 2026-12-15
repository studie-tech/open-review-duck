import { env } from "~/env";

/**
 * How long an automatically requested synchronization waits for its pull
 * request or branch to stop moving before it is analyzed.
 */
export const SYNC_QUIET_PERIOD_MS = env.SYNC_QUIET_PERIOD_SECONDS * 1_000;

/**
 * The longest an automatic synchronization waits in total, counted from the
 * request that opened it, so a branch pushed to without pause is still read.
 */
export const SYNC_MAX_DEFERRAL_MS = Math.max(
  SYNC_QUIET_PERIOD_MS,
  env.SYNC_MAX_DEFERRAL_SECONDS * 1_000,
);

/**
 * How long past its start time a waiting run may stay unstarted before the
 * next request starts it itself instead of waiting on the timer that owns it.
 */
export const OVERDUE_DEFERRAL_MS = 60_000;

/** Reports whether automatic requests wait at all in this deployment. */
export function automaticSyncsWait() {
  return SYNC_QUIET_PERIOD_MS > 0;
}

/**
 * Returns when a waiting run should start after one more request.
 *
 * Each request pushes the start back to a full quiet period after itself,
 * never earlier than an already recorded start and never past the longest
 * wait counted from when the run was opened.
 */
export function deferredStart(input: {
  openedAt: Date;
  requestedAt: Date;
  current?: Date | null;
  /** The earliest start regardless of the request, for a backed-off run. */
  notBefore?: Date;
}) {
  const settled = Math.max(
    input.requestedAt.getTime() + SYNC_QUIET_PERIOD_MS,
    input.notBefore?.getTime() ?? 0,
  );
  const latest = input.openedAt.getTime() + SYNC_MAX_DEFERRAL_MS;
  return new Date(
    Math.min(Math.max(settled, input.current?.getTime() ?? 0), latest),
  );
}

/** Reports whether a waiting run has outlived the timer meant to start it. */
export function deferralOverdue(deferredUntil: Date, now: Date) {
  return deferredUntil.getTime() + OVERDUE_DEFERRAL_MS <= now.getTime();
}

/**
 * How many automatic follow-ups in a row for one pull request wait only the
 * quiet period.
 */
export const FOLLOW_UPS_AT_QUIET_PERIOD = 3;

/**
 * Returns how long the given automatic follow-up in a row waits.
 *
 * Every follow-up needs a new head, so none is ever dropped. A pull request
 * pushed to faster than it can be analyzed waits twice as long with each
 * further follow-up, up to the longest wait, so its load stays bounded. The
 * wait counts from when the follow-up opens, that is when the run before it
 * ended, not from the push: a push early in a long analysis would otherwise
 * have spent the wait before the analysis was even over.
 */
export function followUpQuietMs(followUpCount: number) {
  const beyond = followUpCount - FOLLOW_UPS_AT_QUIET_PERIOD;
  if (beyond <= 0) return SYNC_QUIET_PERIOD_MS;
  return Math.min(SYNC_QUIET_PERIOD_MS * 2 ** beyond, SYNC_MAX_DEFERRAL_MS);
}
