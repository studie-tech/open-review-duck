const CHARACTERS: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

/** Writes out the character references that are common in comments. */
export function decodeEntities(text: string) {
  return text
    .replace(/&#39;/g, "'")
    .replace(
      /&(amp|apos|gt|lt|nbsp|quot);/g,
      (reference, name: string) => CHARACTERS[name] ?? reference,
    );
}

/**
 * Escapes the references inside a comment's code, where they stand for
 * themselves, so that decoding the text around it leaves them as written.
 */
export function protectCodeEntities(markdown: string) {
  return markdown.replace(/(`{3,}|~{3,})[\s\S]*?\1|(`+)[^`\n]+?\2/g, (code) =>
    code.replaceAll("&", "&amp;"),
  );
}
