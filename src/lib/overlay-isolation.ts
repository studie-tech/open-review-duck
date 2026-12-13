const KEEP_INTERACTIVE_TAGS = new Set([
  "DIALOG",
  "LINK",
  "META",
  "NOSCRIPT",
  "SCRIPT",
  "STYLE",
  "TEMPLATE",
]);

/**
 * Makes everything beside a full-screen overlay inert, so keyboard focus and
 * assistive technology stay inside it while the page behind stays mounted.
 *
 * It walks from the overlay up to `<body>` and marks each sibling along the
 * way. Live regions, dialogs and custom elements are left alone: toasts,
 * route announcements and modals opened later must keep working. Only the
 * elements this call marked are released by the returned cleanup.
 */
export function isolateOverlay(overlay: HTMLElement) {
  const marked: Element[] = [];
  let node: Element = overlay;
  while (node.parentElement && node !== node.ownerDocument.body) {
    for (const sibling of node.parentElement.children) {
      if (sibling === node || !staysInteractive(sibling)) continue;
      sibling.setAttribute("inert", "");
      marked.push(sibling);
    }
    node = node.parentElement;
  }
  return () => {
    for (const element of marked) element.removeAttribute("inert");
  };
}

/** Reports whether a sibling should be hidden behind the overlay. */
function staysInteractive(element: Element) {
  return !(
    element.hasAttribute("inert") ||
    KEEP_INTERACTIVE_TAGS.has(element.tagName) ||
    element.tagName.includes("-") ||
    element.hasAttribute("aria-live")
  );
}
