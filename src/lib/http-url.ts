/** Returns whether a value is an absolute HTTP or HTTPS URL. */
export function isHttpUrl(value: string) {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}
