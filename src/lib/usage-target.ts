import { SYMBOL_PATTERN } from "./symbol-peek";

/** The names by which other code refers to a unit. */
export interface UsageTarget {
  /** The declaration the unit is a member of. */
  container?: string;
  name: string;
  path: string;
}

/**
 * Names what other code would call a unit, or returns undefined for a unit
 * that is not a declaration with a name of its own.
 */
export function usageTarget(unit: {
  kind: string;
  name: string;
  path: string;
}): UsageTarget | undefined {
  if (
    !["class", "constant", "function", "method", "variable"].includes(unit.kind)
  )
    return undefined;
  const names = unit.name.split(/\.|#|::/);
  const pattern = new RegExp(SYMBOL_PATTERN);
  const name = names.at(-1);
  if (!name || !names.every((part) => pattern.test(part))) return undefined;
  return { container: names.at(-2), name, path: unit.path };
}
