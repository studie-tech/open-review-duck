/** One attribute of a tag, with its value quoted either way or not at all. */
const ATTRIBUTE = /([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

/** Reads an attribute from the text of one HTML tag. */
export function htmlAttribute(tag: string, name: string) {
  for (const [, key, double, single, bare] of tag.matchAll(ATTRIBUTE)) {
    if (key?.toLowerCase() === name) return double ?? single ?? bare;
  }
  return undefined;
}
