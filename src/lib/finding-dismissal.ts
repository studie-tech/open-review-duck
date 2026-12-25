/** The ways a reviewer can dismiss an AI finding, most telling first. */
export const FINDING_DISMISSALS = ["incorrect", "intended", "minor"] as const;

export type FindingDismissal = (typeof FINDING_DISMISSALS)[number];

/** The longest explanation a dismissal can carry. */
export const DISMISSAL_NOTE_LENGTH = 500;

export const findingDismissals: Record<
  FindingDismissal,
  { label: string; description: string }
> = {
  incorrect: {
    label: "Incorrect",
    description: "The code does not have this problem.",
  },
  intended: {
    label: "Intended",
    description: "The code does this on purpose.",
  },
  minor: {
    label: "Not worth it",
    description: "True, but no reason to change the code.",
  },
};
