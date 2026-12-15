type PrerequisiteUnit = {
  id: string;
  dependencies: string[];
  status: string;
};

/**
 * Lists the changed units a unit relies on, directly or through other changed
 * units, that the reviewer has not signed off yet, in review-path order.
 */
export function unreviewedPrerequisites<Unit extends PrerequisiteUnit>(
  unit: Unit,
  unitsById: ReadonlyMap<string, Unit>,
  pathIndexById: ReadonlyMap<string, number>,
) {
  const seen = new Set<string>([unit.id]);
  const pending = [...unit.dependencies];
  const open: Unit[] = [];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    const dependency = unitsById.get(next);
    if (!dependency) continue;
    if (dependency.status !== "signed_off") open.push(dependency);
    pending.push(...dependency.dependencies);
  }
  return open.sort(
    (left, right) =>
      (pathIndexById.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
      (pathIndexById.get(right.id) ?? Number.MAX_SAFE_INTEGER),
  );
}
