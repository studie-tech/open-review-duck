/** The bounds of one kind of batch, in rows or ids per statement. */
export interface BatchLimits {
  start: number;
  min: number;
  max: number;
}

/** How one batch of a kind went, as far as choosing the next size goes. */
export type BatchOutcome = "timedOut" | "fastFull" | "other";

/** A step faster than this counts towards growing its batch. */
export const FAST_STEP_MILLISECONDS = 1_000;

/** Fast full batches in a row after which a batch doubles. */
const FAST_STEPS_TO_GROW = 4;

/**
 * How long a batch size that timed out stays out of reach. Growing back to
 * it at once would cost another timeout every few steps.
 */
const CEILING_MILLISECONDS = 10 * 60 * 1_000;

/**
 * Learns, per kind of batched step, how many rows a statement can handle on
 * this database right now.
 *
 * What fits in a statement depends on how busy and how large the database
 * is, so each kind starts at its `start` size, doubles after a run of fast
 * full batches, up to its `max`, and halves after a statement timeout, down
 * to its `min`. A size that timed out is not tried again for a while. The
 * sizes live as long as the process, so later work starts from what earlier
 * work learned; `saved` and `restore` carry them over to another process.
 */
export function adaptiveBatchSizes<Kind extends string>(
  limits: Record<Kind, BatchLimits>,
) {
  const learnedSizes = new Map<Kind, number>();
  const fastStreaks = new Map<Kind, number>();
  const ceilings = new Map<Kind, { size: number; until: number }>();
  return {
    limits,
    /** The batch size a kind of step uses next. */
    size(kind: Kind) {
      return learnedSizes.get(kind) ?? limits[kind].start;
    },
    /**
     * The sizes learned so far, and the sizes that timed out with when they
     * may be tried again, for {@link restore} in another process.
     */
    saved(): SavedBatchSize<Kind>[] {
      const now = Date.now();
      return (Object.keys(limits) as Kind[]).flatMap((kind) => {
        const size = learnedSizes.get(kind);
        const ceiling = ceilings.get(kind);
        if (size === undefined && !(ceiling && ceiling.until > now)) return [];
        return [
          {
            kind,
            size: size ?? limits[kind].start,
            ...(ceiling && ceiling.until > now ? { ceiling } : {}),
          },
        ];
      });
    },
    /** Takes over sizes another process learned, within this one's limits. */
    restore(saved: readonly SavedBatchSize<string>[]) {
      for (const entry of saved) {
        if (!Object.hasOwn(limits, entry.kind)) continue;
        const kind = entry.kind as Kind;
        const bounds: BatchLimits = limits[kind];
        learnedSizes.set(
          kind,
          Math.min(bounds.max, Math.max(bounds.min, Math.floor(entry.size))),
        );
        if (entry.ceiling) ceilings.set(kind, { ...entry.ceiling });
      }
    },
    /** Forgets every size learned, as a new process would. */
    forget() {
      learnedSizes.clear();
      fastStreaks.clear();
      ceilings.clear();
    },
    /** Records how one step of a kind went and picks the kind's next size. */
    learn(kind: Kind, size: number, outcome: BatchOutcome) {
      const bounds: BatchLimits = limits[kind];
      const now = Date.now();
      if (outcome === "timedOut") {
        fastStreaks.set(kind, 0);
        ceilings.set(kind, { size, until: now + CEILING_MILLISECONDS });
        learnedSizes.set(kind, Math.max(bounds.min, Math.floor(size / 2)));
        return;
      }
      const streak =
        outcome === "fastFull" ? (fastStreaks.get(kind) ?? 0) + 1 : 0;
      if (streak < FAST_STEPS_TO_GROW) {
        fastStreaks.set(kind, streak);
        return;
      }
      fastStreaks.set(kind, 0);
      const ceiling = ceilings.get(kind);
      const grown = Math.min(bounds.max, size * 2);
      if (ceiling && ceiling.until > now && grown >= ceiling.size) return;
      learnedSizes.set(kind, grown);
    },
  };
}

/** One kind's learned batch size, as {@link adaptiveBatchSizes} saves it. */
export interface SavedBatchSize<Kind extends string> {
  kind: Kind;
  size: number;
  /** A size that timed out, and until when it stays out of reach. */
  ceiling?: { size: number; until: number };
}

/** The batch sizes one {@link adaptiveBatchSizes} call learns. */
export type AdaptiveBatchSizes<Kind extends string> = ReturnType<
  typeof adaptiveBatchSizes<Kind>
>;

/** Reports whether PostgreSQL cancelled a statement at its statement timeout. */
export function isStatementTimeout(cause: unknown) {
  for (
    let current: unknown = cause, depth = 0;
    current && typeof current === "object" && depth < 4;
    current = (current as { cause?: unknown }).cause, depth++
  ) {
    if ((current as { code?: unknown }).code === "57014") return true;
  }
  return false;
}

/**
 * Runs one batched step at the size learned for its kind.
 *
 * A statement timeout rolls back only that attempt: the batch halves and the
 * step runs again, until it fits or the batch is at its minimum, where
 * `stalled` builds the error to raise. Errors other than a statement timeout
 * pass through. `full` tells whether the step had a whole batch to handle, as
 * only those show that a larger batch might fit.
 */
export async function runAdaptiveBatch<Kind extends string, T>(
  sizes: AdaptiveBatchSizes<Kind>,
  kind: Kind,
  attempt: (size: number) => Promise<T>,
  full: (result: T, size: number) => boolean,
  stalled: (message: string, cause: unknown) => Error,
): Promise<{ result: T; size: number }> {
  for (;;) {
    const size = sizes.size(kind);
    const started = performance.now();
    let result: T;
    try {
      result = await attempt(size);
    } catch (cause) {
      if (!isStatementTimeout(cause)) throw cause;
      if (size <= sizes.limits[kind].min) {
        throw stalled(`A ${kind} step timed out at ${size} rows`, cause);
      }
      sizes.learn(kind, size, "timedOut");
      continue;
    }
    const fast = performance.now() - started < FAST_STEP_MILLISECONDS;
    sizes.learn(kind, size, fast && full(result, size) ? "fastFull" : "other");
    return { result, size };
  }
}
