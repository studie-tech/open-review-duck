/** The sections of the repository review cockpit. */
export const COCKPIT_SECTIONS = [
  "overview",
  "findings",
  "rules",
  "history",
] as const;

/** One section of the repository review cockpit. */
export type CockpitSection = (typeof COCKPIT_SECTIONS)[number];

/** Reads a cockpit section from a URL value, falling back to Overview. */
export function parseCockpitSection(
  value: string | string[] | null | undefined,
): CockpitSection {
  return (
    COCKPIT_SECTIONS.find((section) => section === value) ?? COCKPIT_SECTIONS[0]
  );
}

/** Builds the cockpit address of one monitored branch and section. */
export function cockpitHref(
  monitorId: string,
  section: CockpitSection = "overview",
) {
  const params = new URLSearchParams({ monitor: monitorId });
  if (section !== "overview") params.set("section", section);
  return `/repo-reviews?${params.toString()}`;
}
