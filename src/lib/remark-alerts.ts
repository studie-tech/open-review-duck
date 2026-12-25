/** The kinds of alert a provider's Markdown knows, as `> [!NOTE]`. */
export const ALERT_KINDS = [
  "note",
  "tip",
  "important",
  "warning",
  "caution",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

const MARKER = new RegExp(
  `^\\[!(${ALERT_KINDS.join("|")})\\][ \\t]*(?:\\r?\\n|$)`,
  "i",
);

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hProperties?: Record<string, unknown> };
}

/** Marks a quote that starts like an alert, and drops the marker itself. */
function markAlert(quote: MarkdownNode) {
  const paragraph = quote.children?.[0];
  const text = paragraph?.children?.[0];
  if (paragraph?.type !== "paragraph" || text?.type !== "text") return;
  const marker = MARKER.exec(text.value ?? "");
  const following = paragraph.children?.[1];
  // A marker shares its line with nothing else, not even a link or emphasis.
  const alone =
    marker?.[0].endsWith("\n") || !following || following.type === "break";
  if (!marker?.[1] || !alone) return;
  text.value = text.value?.slice(marker[0].length);
  if (!text.value) {
    paragraph.children?.splice(0, following?.type === "break" ? 2 : 1);
  }
  if (paragraph.children?.length === 0) quote.children?.shift();
  quote.data = {
    ...quote.data,
    hProperties: {
      ...quote.data?.hProperties,
      dataAlert: marker[1].toLowerCase(),
    },
  };
}

/** Finds the alerts anywhere in a document, such as inside a list. */
function visit(node: MarkdownNode) {
  if (node.type === "blockquote") markAlert(node);
  for (const child of node.children ?? []) visit(child);
}

/** Reads alerts such as `> [!WARNING]`, which are plain quotes to Markdown. */
export function remarkAlerts() {
  return visit;
}
