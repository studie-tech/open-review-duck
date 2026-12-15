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
}) {
  const settled = input.requestedAt.getTime() + SYNC_QUIET_PERIOD_MS;
  const latest = input.openedAt.getTime() + SYNC_MAX_DEFERRAL_MS;
  return new Date(
    Math.min(Math.max(settled, input.current?.getTime() ?? 0), latest),
  );
}

/** Reports whether a waiting run has outlived the timer meant to start it. */
export function deferralOverdue(deferredUntil: Date, now: Date) {
  return deferredUntil.getTime() + OVERDUE_DEFERRAL_MS <= now.getTime();
}
