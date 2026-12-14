"use client";

import { Moon, Sun } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";

import {
  THEME_COOKIE_NAME,
  THEME_STORAGE_KEY,
  type ThemePreference,
  themePreference,
} from "~/lib/theme-preference";
import { cn } from "~/lib/utils";

/** Returns the theme currently applied to the document. */
function getCurrentTheme(): ThemePreference {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

/** Notifies a listener whenever the document's theme class changes. */
function subscribeToTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class"],
  });
  return () => observer.disconnect();
}

/** Reports whether the dark theme is active in the browser. */
function darkThemeSnapshot() {
  return getCurrentTheme() === "dark";
}

/** Renders as light on the server; the browser value follows after hydration. */
function serverThemeSnapshot() {
  return false;
}

/** Returns the explicit theme choice saved in storage or the theme cookie. */
function savedThemePreference(): ThemePreference | undefined {
  const cookie = document.cookie
    .split("; ")
    .find((entry) => entry.startsWith(`${THEME_COOKIE_NAME}=`))
    ?.slice(THEME_COOKIE_NAME.length + 1);
  return (
    themePreference(localStorage.getItem(THEME_STORAGE_KEY)) ??
    themePreference(cookie)
  );
}

/** Updates the favicon assets to match the active color theme. */
function syncFavicon(theme: ThemePreference) {
  for (const icon of document.querySelectorAll<HTMLLinkElement>(
    'link[rel~="icon"][type="image/svg+xml"]',
  )) {
    icon.href = `/reviewduck.svg#${theme}`;
  }
}

/** Applies the selected color theme to the current document. */
function applyTheme(theme: ThemePreference) {
  document.documentElement.classList.toggle("dark", theme === "dark");
  document.documentElement.style.colorScheme = theme;
  syncFavicon(theme);
}

/** Toggles and persists the color theme for both pointer and keyboard actions. */
export function toggleColorTheme() {
  const nextTheme = getCurrentTheme() === "dark" ? "light" : "dark";
  applyTheme(nextTheme);
  localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
  // biome-ignore lint/suspicious/noDocumentCookie: the cookie lets the server render the selected theme before hydration
  document.cookie = `${THEME_COOKIE_NAME}=${nextTheme}; Path=/; Max-Age=31536000; SameSite=Lax`;
}

/** Renders the theme toggle interface. */
export function ThemeToggle({
  className,
  title = "Switch between light and dark themes",
  "aria-describedby": describedBy,
  "aria-keyshortcuts": keyShortcuts,
}: {
  className?: string;
  title?: string;
  "aria-describedby"?: string;
  "aria-keyshortcuts"?: string;
}) {
  const dark = useSyncExternalStore(
    subscribeToTheme,
    darkThemeSnapshot,
    serverThemeSnapshot,
  );

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    /** Applies a system theme change when no explicit preference is stored. */
    const syncSystemTheme = (event: MediaQueryListEvent) => {
      if (savedThemePreference()) {
        return;
      }

      const nextTheme = event.matches ? "dark" : "light";
      applyTheme(nextTheme);
    };

    media.addEventListener("change", syncSystemTheme);
    return () => media.removeEventListener("change", syncSystemTheme);
  }, []);

  return (
    <button
      type="button"
      aria-label="Dark theme"
      aria-pressed={dark}
      aria-describedby={describedBy}
      aria-keyshortcuts={keyShortcuts}
      title={describedBy ? undefined : title}
      onClick={toggleColorTheme}
      className={cn(
        "text-mist hover:text-cloud hover:bg-surface-hover grid size-10 place-items-center rounded-xl border border-line bg-surface/75 transition",
        className,
      )}
    >
      <Moon className="size-[17px] dark:hidden" aria-hidden="true" />
      <Sun className="hidden size-[17px] dark:block" aria-hidden="true" />
    </button>
  );
}
