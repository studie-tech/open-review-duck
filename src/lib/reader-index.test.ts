import { describe, expect, it } from "vitest";
import {
  decodeReaderUnitState,
  decodeReaderUnitStates,
  encodeReaderUnitState,
  encodeReaderUnitStates,
  type ReaderUnitState,
  readerFileEntry,
  restoreReaderUnitState,
  signOffReaderUnitState,
  signOffReaderUnitStates,
  unreviewReaderUnitState,
  unreviewReaderUnitStates,
  withReaderUnitStates,
} from "./reader-index";

const file = {
  id: "file-1",
  path: "src/reader.ts",
  previousPath: null,
  changeType: "modified",
  additions: 4,
  deletions: 1,
  isBinary: false,
  skipReason: null,
};

/** Builds one unit state with pending defaults. */
function state(overrides: Partial<ReaderUnitState> = {}): ReaderUnitState {
  return {
    status: "pending",
    signOffOrigin: "none",
    revisionState: "initial",
    changedSinceSignOff: false,
    ...overrides,
  };
}

const DISTINCT_STATES: ReaderUnitState[] = (
  ["initial", "new", "updated", "unchanged"] as const
).flatMap((revisionState) => [
  state({ revisionState }),
  state({ revisionState, status: "changed", changedSinceSignOff: true }),
  state({ revisionState, status: "changed" }),
  state({ revisionState, status: "waiting" }),
  state({ revisionState, status: "waiting", changedSinceSignOff: true }),
  state({ revisionState, status: "signed_off", signOffOrigin: "current" }),
  state({ revisionState, status: "signed_off", signOffOrigin: "preserved" }),
]);

describe("reader unit state codec", () => {
  it("round-trips every state the reader draws through one character", () => {
    const encoded = DISTINCT_STATES.map(encodeReaderUnitState);
    expect(encoded.every((character) => character.length === 1)).toBe(true);
    expect(new Set(encoded).size).toBe(DISTINCT_STATES.length);
    expect(encoded.map(decodeReaderUnitState)).toEqual(DISTINCT_STATES);
    expect(
      decodeReaderUnitStates(encodeReaderUnitStates(DISTINCT_STATES)),
    ).toEqual(DISTINCT_STATES);
  });

  it("encodes characters that survive a URL and JSON unescaped", () => {
    expect(encodeReaderUnitStates(DISTINCT_STATES)).toMatch(/^[\w-]+$/);
  });

  it("refuses a character it never produced", () => {
    expect(() => decodeReaderUnitState("~")).toThrow(/Unknown/);
  });
});

describe("reader unit sign-off", () => {
  const before = encodeReaderUnitStates([
    state(),
    state({ status: "waiting" }),
    state({
      status: "signed_off",
      signOffOrigin: "preserved",
      revisionState: "updated",
    }),
  ]);

  it("signs off only the unit at the given position", () => {
    expect(decodeReaderUnitStates(signOffReaderUnitState(before, 0))).toEqual([
      state({ status: "signed_off", signOffOrigin: "current" }),
      state({ status: "waiting" }),
      decodeReaderUnitStates(before)[2],
    ]);
    expect(signOffReaderUnitState(before, 1)).toBe(before);
    expect(signOffReaderUnitState(before, 3)).toBe(before);
  });

  it("returns only the unit at the given position to review", () => {
    expect(decodeReaderUnitStates(unreviewReaderUnitState(before, 2))).toEqual([
      state(),
      state({ status: "waiting" }),
      state({ status: "changed", revisionState: "updated" }),
    ]);
  });

  it("restores one unit and keeps what other saves wrote since", () => {
    const signedFirst = signOffReaderUnitState(before, 0);
    const bothChanged = unreviewReaderUnitState(signedFirst, 2);
    const restored = restoreReaderUnitState(bothChanged, 2, before.charAt(2));
    expect(decodeReaderUnitStates(restored)).toEqual([
      state({ status: "signed_off", signOffOrigin: "current" }),
      state({ status: "waiting" }),
      decodeReaderUnitStates(before)[2],
    ]);
  });
});

describe("reader file sign-off", () => {
  it("signs off outstanding units and keeps waiting and signed ones", () => {
    const before = encodeReaderUnitStates([
      state(),
      state({ status: "changed", changedSinceSignOff: true }),
      state({ status: "waiting" }),
      state({ status: "signed_off", signOffOrigin: "preserved" }),
    ]);
    expect(decodeReaderUnitStates(signOffReaderUnitStates(before))).toEqual([
      state({ status: "signed_off", signOffOrigin: "current" }),
      state({ status: "signed_off", signOffOrigin: "current" }),
      state({ status: "waiting" }),
      state({ status: "signed_off", signOffOrigin: "preserved" }),
    ]);
  });

  it("returns signed units to review as changed only when a revision updated them", () => {
    const before = encodeReaderUnitStates([
      state({ status: "signed_off", signOffOrigin: "current" }),
      state({
        status: "signed_off",
        signOffOrigin: "preserved",
        revisionState: "updated",
      }),
      state({ status: "waiting" }),
    ]);
    expect(decodeReaderUnitStates(unreviewReaderUnitStates(before))).toEqual([
      state(),
      state({ status: "changed", revisionState: "updated" }),
      state({ status: "waiting" }),
    ]);
  });
});

describe("reader file entries", () => {
  it("counts a file's progress from its encoded states", () => {
    const entry = readerFileEntry(
      file,
      encodeReaderUnitStates([
        state({ status: "signed_off", signOffOrigin: "current" }),
        state({ status: "waiting", revisionState: "new" }),
        state({ status: "changed", revisionState: "updated" }),
      ]),
    );
    expect(entry).toMatchObject({
      id: "file-1",
      reviewedUnits: 1,
      waitingUnits: 1,
      newUnits: 1,
      updatedUnits: 1,
      totalUnits: 3,
      state: "partial",
    });
    expect(entry.units.map(({ id, path }) => [id, path])).toEqual([
      ["file-1:0", "src/reader.ts"],
      ["file-1:1", "src/reader.ts"],
      ["file-1:2", "src/reader.ts"],
    ]);
  });

  it.each([
    ["", "empty"],
    [encodeReaderUnitStates([state()]), "pending"],
    [
      encodeReaderUnitStates([
        state({ status: "signed_off", signOffOrigin: "current" }),
      ]),
      "reviewed",
    ],
    [
      encodeReaderUnitStates([
        state({ status: "signed_off", signOffOrigin: "current" }),
        state({ status: "waiting" }),
      ]),
      "waiting",
    ],
  ])("reads %j as a %s file", (encoded, expected) => {
    expect(readerFileEntry(file, encoded).state).toBe(expected);
  });

  it("lays the reader's states over loaded units in review order", () => {
    const units = [
      { id: "a", name: "first", ...state() },
      { id: "b", name: "second", ...state() },
    ];
    const signed = signOffReaderUnitStates(encodeReaderUnitStates(units));
    expect(withReaderUnitStates(units, signed)).toEqual([
      {
        id: "a",
        name: "first",
        ...state({ status: "signed_off", signOffOrigin: "current" }),
      },
      {
        id: "b",
        name: "second",
        ...state({ status: "signed_off", signOffOrigin: "current" }),
      },
    ]);
    // States for another shape of the file leave the loaded units as they are.
    expect(withReaderUnitStates(units, signed.slice(1))).toEqual(units);
    expect(withReaderUnitStates(units, undefined)).toEqual(units);
  });
});
