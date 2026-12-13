/**
 * Formats a count with its noun in the matching number: "1 pull request",
 * "3 pull requests". Irregular nouns pass their plural explicitly.
 */
export function countLabel(
  count: number,
  singular: string,
  plural = `${singular}s`,
) {
  return `${count} ${count === 1 ? singular : plural}`;
}
