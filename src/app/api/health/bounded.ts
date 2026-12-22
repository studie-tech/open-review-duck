/** Bound the response even when a database pool or provider SDK is still waiting. */
export async function bounded<T>(check: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      check,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), 8_000);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}
