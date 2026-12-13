"use client";

import Link from "next/link";
import { type ReactNode, useSyncExternalStore } from "react";

/**
 * Returns whether Clerk's client cookie says this browser has a signed-in session.
 *
 * Clerk keeps `__client_uat` (optionally suffixed per instance) readable by
 * scripts; it holds `0` once the browser signs out. It is only a hint for
 * choosing a label: protected pages still verify the session on the server.
 */
export function hasSignedInSessionHint(cookieHeader: string) {
  return cookieHeader.split(";").some((cookie) => {
    const [name, value] = cookie.trim().split("=");
    return (
      (name === "__client_uat" || name?.startsWith("__client_uat_")) &&
      Boolean(value) &&
      value !== "0"
    );
  });
}

/** Never changes during a page view; the hint is read once after hydration. */
function subscribe() {
  return () => {};
}

/** Treats the server render and hydration as signed out. */
function signedOutSnapshot() {
  return false;
}

/** Reads the session hint in the browser. */
function browserSnapshot() {
  return hasSignedInSessionHint(document.cookie);
}

export interface AccountDestination {
  href: string;
  label: string;
}

/**
 * Links a public page to the account area with wording that fits the visitor.
 *
 * The public page stays free of Clerk's scripts, so the signed-out destination
 * is rendered first and a returning member sees the workspace label as soon as
 * the page hydrates. `data-session` exposes the choice so surrounding layout
 * can make room for the longer signed-in label.
 */
export function AccountLink({
  signedOut,
  signedIn,
  className,
  leading,
  trailing,
}: {
  signedOut: AccountDestination;
  signedIn: AccountDestination;
  className?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
}) {
  const hasSession = useSyncExternalStore(
    subscribe,
    browserSnapshot,
    signedOutSnapshot,
  );
  const destination = hasSession ? signedIn : signedOut;
  return (
    <Link
      href={destination.href}
      prefetch={false}
      rel="nofollow"
      data-session={hasSession ? "signed-in" : "signed-out"}
      className={className}
    >
      {leading}
      {destination.label}
      {trailing}
    </Link>
  );
}
