/**
 * Names the advisory lock every closer of one review tree contends for.
 *
 * Closers take it exclusively; a child recording usage takes it shared, so its
 * tokens land either before a closer rolls the tree up or after it settled.
 */
export function deepReviewTreeLockKey(parentJobId: string) {
  return `deep-review:cancel:${parentJobId}`;
}
