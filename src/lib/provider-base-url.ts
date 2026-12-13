/** The outcome of reading a provider API or organization URL a person typed. */
export type ProviderBaseUrlResult =
  | { ok: true; url: string | undefined }
  | { ok: false; message: string };

/**
 * Reads a provider URL into one canonical spelling, so the same endpoint always
 * compares equal: surrounding whitespace, host case, a default port and
 * trailing slashes do not change which server or account a token reaches.
 * An empty value means the provider's public cloud and yields no URL.
 */
export function parseProviderBaseUrl(
  value: string | undefined,
): ProviderBaseUrlResult {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return { ok: true, url: undefined };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return {
      ok: false,
      message: "Enter the full URL, including https://.",
    };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return {
      ok: false,
      message: "The URL must start with https:// (or http:// on your network).",
    };
  }
  if (url.username || url.password) {
    return {
      ok: false,
      message:
        "Remove the user name and password from the URL. The token is the only credential ReviewDuck needs.",
    };
  }
  if (url.search || url.hash) {
    return {
      ok: false,
      message: "Remove the query string or # fragment from the URL.",
    };
  }
  const path = url.pathname.replace(/\/+$/, "");
  return { ok: true, url: `${url.protocol}//${url.host}${path}` };
}
