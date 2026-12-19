/**
 * The time limit for a test that runs repository-sized input. Such a test
 * takes seconds alone and several times longer while every other suite
 * competes for the machine; the regressions it guards against, quadratic
 * growth or deep recursion, take minutes or never finish.
 */
export const REPOSITORY_SCALE_TIMEOUT_MS = 120_000;
