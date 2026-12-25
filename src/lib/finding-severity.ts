/** How bad a finding of an AI review is, worst first. */
export const FINDING_SEVERITIES = [
  "critical",
  "high",
  "medium",
  "low",
] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

/** The mildest findings a repository can ask its reviews for. */
export const FINDING_THRESHOLDS = ["low", "medium", "high"] as const;
export type FindingThreshold = (typeof FINDING_THRESHOLDS)[number];

/** Tells whether a finding is at least as bad as a repository asks for. */
export function meetsSeverity(
  severity: FindingSeverity,
  threshold: FindingSeverity,
) {
  return (
    FINDING_SEVERITIES.indexOf(severity) <=
    FINDING_SEVERITIES.indexOf(threshold)
  );
}
