import type {
  ReviewFileEntry,
  ReviewFileManifestEntry,
} from "~/lib/review-files";

/**
 * The compact review state of every unit in a repository snapshot.
 *
 * A whole-branch read can hold tens of thousands of units. The reader only
 * needs each unit's review state to draw progress, filters and the file
 * tree, so the index carries one character per unit, grouped by file in
 * review order, and the units' names, ranges and sources are fetched for one
 * file at a time when it is opened.
 */

export type ReaderUnitStatus = "pending" | "changed" | "waiting" | "signed_off";
export type ReaderSignOffOrigin = "none" | "current" | "preserved";
export type ReaderRevisionState = "initial" | "new" | "updated" | "unchanged";

/** The review state one unit contributes to its file's progress. */
export interface ReaderUnitState {
  status: ReaderUnitStatus;
  signOffOrigin: ReaderSignOffOrigin;
  revisionState: ReaderRevisionState;
  changedSinceSignOff: boolean;
}

/**
 * The review states the reader tells apart.
 *
 * Where a sign-off came from only shows on a signed unit, and "changed since
 * your sign-off" only matters to a unit still to read, so these cases cover
 * every state the reader draws. A unit returned to review after a revision
 * updated it reads as changed without having changed since a sign-off.
 */
const REVIEW_STATES = [
  { status: "pending", signOffOrigin: "none", changedSinceSignOff: false },
  { status: "changed", signOffOrigin: "none", changedSinceSignOff: true },
  { status: "waiting", signOffOrigin: "none", changedSinceSignOff: false },
  { status: "waiting", signOffOrigin: "none", changedSinceSignOff: true },
  {
    status: "signed_off",
    signOffOrigin: "current",
    changedSinceSignOff: false,
  },
  {
    status: "signed_off",
    signOffOrigin: "preserved",
    changedSinceSignOff: false,
  },
  { status: "changed", signOffOrigin: "none", changedSinceSignOff: false },
] as const;

const REVISION_STATES = ["initial", "new", "updated", "unchanged"] as const;

const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Finds the review case a unit state falls in. */
function reviewStateIndex(state: Omit<ReaderUnitState, "revisionState">) {
  switch (state.status) {
    case "signed_off":
      return state.signOffOrigin === "preserved" ? 5 : 4;
    case "waiting":
      return state.changedSinceSignOff ? 3 : 2;
    case "changed":
      return state.changedSinceSignOff ? 1 : 6;
    default:
      return state.changedSinceSignOff ? 1 : 0;
  }
}

/** Encodes one unit's review state as a single character. */
export function encodeReaderUnitState(state: ReaderUnitState) {
  const revision = REVISION_STATES.indexOf(state.revisionState);
  return ALPHABET.charAt(
    reviewStateIndex(state) * REVISION_STATES.length + Math.max(0, revision),
  );
}

const DECODED = Array.from(
  { length: REVIEW_STATES.length * REVISION_STATES.length },
  (_, code): ReaderUnitState => {
    const review = REVIEW_STATES[Math.floor(code / REVISION_STATES.length)];
    return {
      status: review?.status ?? "pending",
      signOffOrigin: review?.signOffOrigin ?? "none",
      changedSinceSignOff: review?.changedSinceSignOff ?? false,
      revisionState:
        REVISION_STATES[code % REVISION_STATES.length] ?? "initial",
    };
  },
);

/** Decodes one character back into the unit state it encodes. */
export function decodeReaderUnitState(character: string): ReaderUnitState {
  const decoded = DECODED[ALPHABET.indexOf(character)];
  if (!decoded) throw new Error(`Unknown reader unit state "${character}"`);
  return decoded;
}

/** Encodes a file's unit states in review order. */
export function encodeReaderUnitStates(states: readonly ReaderUnitState[]) {
  return states.map(encodeReaderUnitState).join("");
}

/** Decodes a file's unit states in review order. */
export function decodeReaderUnitStates(encoded: string) {
  return Array.from(encoded, decodeReaderUnitState);
}

/** Signs off one outstanding unit; a waiting or signed unit keeps its state. */
function signedOff(state: ReaderUnitState): ReaderUnitState {
  return state.status === "signed_off" || state.status === "waiting"
    ? state
    : {
        ...state,
        status: "signed_off",
        signOffOrigin: "current",
        changedSinceSignOff: false,
      };
}

/**
 * Returns one signed unit to review: a unit a revision updated reads as
 * changed, any other as pending.
 */
function returnedToReview(state: ReaderUnitState): ReaderUnitState {
  return state.status === "signed_off"
    ? {
        ...state,
        status: state.revisionState === "updated" ? "changed" : "pending",
        signOffOrigin: "none",
        changedSinceSignOff: false,
      }
    : state;
}

/**
 * Signs off a file's outstanding units, as the file sign-off does on the
 * server: waiting and already signed units keep their state.
 */
export function signOffReaderUnitStates(encoded: string) {
  return encodeReaderUnitStates(decodeReaderUnitStates(encoded).map(signedOff));
}

/**
 * Returns a file's signed units to review, as the file return does on the
 * server: a unit a revision updated reads as changed, any other as pending.
 */
export function unreviewReaderUnitStates(encoded: string) {
  return encodeReaderUnitStates(
    decodeReaderUnitStates(encoded).map(returnedToReview),
  );
}

/** Replaces the state of the unit at one position of a file's states. */
function withUnitState(
  encoded: string,
  position: number,
  update: (state: ReaderUnitState) => ReaderUnitState,
) {
  const character = encoded.charAt(position);
  if (!character) return encoded;
  return (
    encoded.slice(0, position) +
    encodeReaderUnitState(update(decodeReaderUnitState(character))) +
    encoded.slice(position + 1)
  );
}

/** Signs off the unit at one position of a file's states. */
export function signOffReaderUnitState(encoded: string, position: number) {
  return withUnitState(encoded, position, signedOff);
}

/** Returns the unit at one position of a file's states to review. */
export function unreviewReaderUnitState(encoded: string, position: number) {
  return withUnitState(encoded, position, returnedToReview);
}

/**
 * Puts back the state one unit had before a save that failed, leaving the
 * rest of the file as other saves left it.
 */
export function restoreReaderUnitState(
  encoded: string,
  position: number,
  previous: string,
) {
  return withUnitState(encoded, position, () =>
    decodeReaderUnitState(previous),
  );
}

/** One file of the reader index: its manifest row and its units' states. */
export interface ReaderIndexFile extends ReviewFileManifestEntry {
  unitStates: string;
}

/** The review state of one unit as the file tree and progress read it. */
export interface ReaderFileUnit extends ReaderUnitState {
  id: string;
  path: string;
}

/**
 * Derives a file's tree entry from its encoded unit states.
 *
 * The units carry no names or ranges, only the state progress, filters and
 * sign-off read, under ids that are local to this file.
 */
export function readerFileEntry(
  file: ReviewFileManifestEntry,
  unitStates: string,
): ReviewFileEntry<ReaderFileUnit> {
  const units = decodeReaderUnitStates(unitStates).map(
    (state, index): ReaderFileUnit => ({
      ...state,
      id: `${file.id}:${index}`,
      path: file.path,
    }),
  );
  let reviewedUnits = 0;
  let waitingUnits = 0;
  let newUnits = 0;
  let updatedUnits = 0;
  for (const unit of units) {
    if (unit.status === "signed_off") reviewedUnits += 1;
    else if (unit.status === "waiting") waitingUnits += 1;
    if (unit.revisionState === "new") newUnits += 1;
    else if (unit.revisionState === "updated") updatedUnits += 1;
  }
  const totalUnits = units.length;
  return {
    ...file,
    units,
    reviewedUnits,
    waitingUnits,
    newUnits,
    updatedUnits,
    totalUnits,
    state:
      totalUnits === 0
        ? "empty"
        : reviewedUnits === totalUnits
          ? "reviewed"
          : waitingUnits > 0 && reviewedUnits + waitingUnits === totalUnits
            ? "waiting"
            : reviewedUnits > 0 || waitingUnits > 0
              ? "partial"
              : "pending",
  };
}

/**
 * Lays a file's current unit states over its loaded units, which arrive in
 * the same review order the index encodes them in.
 *
 * The reader's own states win, so a sign-off still being saved shows on the
 * units of a file opened while it is in flight.
 */
export function withReaderUnitStates<Unit extends ReaderUnitState>(
  units: readonly Unit[],
  unitStates: string | undefined,
): Unit[] {
  if (unitStates === undefined || unitStates.length !== units.length) {
    return [...units];
  }
  const states = decodeReaderUnitStates(unitStates);
  return units.map((unit, index) => {
    const state = states[index];
    return state ? { ...unit, ...state } : unit;
  });
}
