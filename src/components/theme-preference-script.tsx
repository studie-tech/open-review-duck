import { THEME_COOKIE_NAME, THEME_STORAGE_KEY } from "~/lib/theme-preference";

/**
 * Applies the saved or system color theme and keeps the server cookie in step.
 *
 * It runs while the browser parses `<head>`, before the first paint, so a
 * visitor whose system prefers dark never sees the light page first.
 */
export const themePreferenceScript = `(() => {
  try {
    const cookie = document.cookie.match(/(?:^|; )${THEME_COOKIE_NAME}=(dark|light)(?:;|$)/);
    const saved = localStorage.getItem("${THEME_STORAGE_KEY}") ?? cookie?.[1];
    const dark = saved === "dark" ||
      (saved !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.style.colorScheme = dark ? "dark" : "light";
    if (saved === "dark" || saved === "light") {
      document.cookie = "${THEME_COOKIE_NAME}=" + saved +
        "; Path=/; Max-Age=31536000; SameSite=Lax";
    }
    const syncFavicon = () => {
      for (const icon of document.querySelectorAll('link[rel~="icon"][type="image/svg+xml"]')) {
        icon.href = "/reviewduck.svg#" + (dark ? "dark" : "light");
      }
    };
    syncFavicon();
    document.addEventListener("DOMContentLoaded", syncFavicon, { once: true });
  } catch {}
})();`;

/** Renders the blocking theme script into the document head. */
export function ThemePreferenceScript({ nonce }: { nonce?: string }) {
  return (
    <script
      id="theme-preference"
      nonce={nonce}
      suppressHydrationWarning
      // biome-ignore lint/security/noDangerouslySetInnerHtml: a constant script must run before the first paint, which only an inline script can do.
      dangerouslySetInnerHTML={{ __html: themePreferenceScript }}
    />
  );
}
