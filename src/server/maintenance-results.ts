type MaintenanceTask = () => Promise<unknown>;

/** Runs independent maintenance tasks without discarding successful results. */
export async function settleMaintenanceTasks(
  tasks: Record<string, MaintenanceTask>,
) {
  const entries = Object.entries(tasks);
  const settled = await Promise.allSettled(
    entries.map(([, task]) => Promise.resolve().then(task)),
  );
  let failed = false;
  const results = Object.fromEntries(
    settled.map((result, index) => {
      const name = entries[index]?.[0] ?? `task-${index}`;
      if (result.status === "fulfilled") return [name, result.value];
      failed = true;
      return [
        name,
        {
          error:
            result.reason instanceof Error
              ? result.reason.message
              : "Maintenance task failed",
        },
      ];
    }),
  );
  return { failed, results };
}

/**
 * Keeps only the tasks a comma-separated `only` list names, or every task
 * when there is no list. A list that names no task, or names a task that
 * does not exist, is an error, so a mistyped request does not silently run
 * nothing or everything.
 */
export function selectMaintenanceTasks(
  tasks: Record<string, MaintenanceTask>,
  only: string | null,
) {
  if (!only) return tasks;
  const names = only
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0) throw new Error("The task list names no tasks");
  const unknown = names.filter((name) => !Object.hasOwn(tasks, name));
  if (unknown.length > 0) {
    throw new Error(`Unknown maintenance tasks: ${unknown.join(", ")}`);
  }
  return Object.fromEntries(names.map((name) => [name, tasks[name]])) as Record<
    string,
    MaintenanceTask
  >;
}
