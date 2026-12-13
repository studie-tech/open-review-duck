/** The subset of a click event the navigation check reads. */
interface NavigationClick {
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  target: EventTarget | null;
}

/**
 * Returns the in-app destination a click would navigate to, or null when the
 * click leaves the document alone: a modified or non-primary click, a link
 * opened elsewhere, a download, another origin (left to `beforeunload`), or a
 * jump within the current page.
 */
export function inAppNavigationTarget(
  event: NavigationClick,
  current: Pick<Location, "href">,
) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return null;
  }
  const target = event.target;
  if (!target || !("closest" in target)) return null;
  const anchor = (target as Element).closest<HTMLAnchorElement>("a[href]");
  if (!anchor) return null;
  const opensElsewhere = anchor.target && anchor.target !== "_self";
  if (opensElsewhere || anchor.hasAttribute("download")) return null;

  const here = new URL(current.href);
  const destination = new URL(anchor.getAttribute("href") ?? "", here);
  if (destination.origin !== here.origin) return null;
  if (
    destination.pathname === here.pathname &&
    destination.search === here.search
  ) {
    return null;
  }
  return `${destination.pathname}${destination.search}${destination.hash}`;
}
