// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useCallback, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CommandCenterItem,
  useCommandCenterBindings,
} from "~/components/command-center";
import { PageCommandCenterProvider } from "~/components/page-command-center";

const navigateSpy = vi.hoisted(() => vi.fn());
const mutationSpies = vi.hoisted(() => ({
  addRuleMutate: vi.fn(),
  signOffMutate: vi.fn(),
  signOffOptions: vi.fn(),
  signOffIsPending: vi.fn(() => false),
  unreviewMutate: vi.fn(),
  signOffUnitMutate: vi.fn(),
  signOffUnitOptions: vi.fn(),
  unreviewUnitMutate: vi.fn(),
  unreviewUnitOptions: vi.fn(),
}));
const sourceHydrationSpies = vi.hoisted(() => ({
  hydrate: vi.fn(
    async (
      sources: Array<{ path: string; source: string }>,
      _snapshotId: string,
      _cache: Map<string, Promise<Uint8Array>>,
      _concurrency: number,
      _signal?: AbortSignal,
      onHydrated?: (
        index: number,
        source: { path: string; source: string },
      ) => void,
    ) => {
      const units = sources.map((source, index) => {
        const hydrated = {
          ...source,
          source: source.source || `hydrated ${source.path}`,
        };
        onHydrated?.(index, hydrated);
        return hydrated;
      });
      return {
        failures: [],
        successfulIndexes: units.map((_unit, index) => index),
        units,
      };
    },
  ),
}));

vi.mock("~/lib/private-source-client", () => ({
  hydratePrivateReviewSources: sourceHydrationSpies.hydrate,
  VerifiedPrivateSourceCache: class {},
}));

const readerQueries = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const queries = {
    index: undefined as unknown,
    indexOptions: undefined as unknown,
    indexFetching: false,
    fileFetching: false,
    files: new Map<string, unknown>(),
    fileErrors: new Map<string, { message: string }>(),
    fetchFile: vi.fn(),
    refetchFile: vi.fn(),
    error: null as { message: string } | null,
    refetch: vi.fn(),
    cancelIndex: vi.fn(),
    invalidateIndex: vi.fn(),
    /** Replaces the cached index and tells its readers. */
    setIndex(next: unknown) {
      queries.index = next;
      for (const listener of listeners) listener();
    },
    /** Subscribes one reader of the cached index. */
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return queries;
});
readerQueries.fetchFile.mockImplementation(async ({ path }: { path: string }) =>
  readerQueries.files.get(path),
);

const panelSpy = vi.hoisted(() =>
  vi.fn<(props: { onSelect: unknown; onToggle: unknown }) => void>(),
);
vi.mock("~/components/review/review-files-panel", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("~/components/review/review-files-panel")
    >();
  return {
    ...actual,
    ReviewFilesPanel: (
      props: Parameters<typeof actual.ReviewFilesPanel>[0],
    ) => {
      panelSpy(props);
      return <actual.ReviewFilesPanel {...props} />;
    },
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: navigateSpy }),
}));

vi.mock("~/trpc/react", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    api: {
      useUtils: () => ({
        repoReviews: { rules: { invalidate: vi.fn() } },
        review: {
          readerFile: { fetch: readerQueries.fetchFile },
          readerIndex: {
            cancel: readerQueries.cancelIndex,
            invalidate: readerQueries.invalidateIndex,
            setData: (
              _input: unknown,
              updater: (current: unknown) => unknown,
            ) => readerQueries.setIndex(updater(readerQueries.index)),
          },
        },
      }),
      repoReviews: {
        addRule: {
          useMutation: () => ({
            mutate: mutationSpies.addRuleMutate,
            isPending: false,
          }),
        },
      },
      review: {
        readerIndex: {
          useQuery: (_input: unknown, options: unknown) => {
            readerQueries.indexOptions = options;
            return {
              data: useSyncExternalStore(
                readerQueries.subscribe,
                () => readerQueries.index,
              ),
              error: readerQueries.error,
              isFetching: readerQueries.indexFetching,
              refetch: readerQueries.refetch,
            };
          },
        },
        readerFile: {
          useQuery: (
            input: { path: string },
            options?: { enabled?: boolean },
          ) => {
            const error =
              options?.enabled === false
                ? undefined
                : readerQueries.fileErrors.get(input.path);
            return {
              data:
                options?.enabled === false || error
                  ? undefined
                  : readerQueries.files.get(input.path),
              isError: Boolean(error),
              isFetching: readerQueries.fileFetching,
              error,
              refetch: readerQueries.refetchFile,
            };
          },
        },
        signOffFile: {
          useMutation: (options: unknown) => {
            mutationSpies.signOffOptions(options);
            return {
              mutate: mutationSpies.signOffMutate,
              isPending: mutationSpies.signOffIsPending(),
              variables: undefined,
            };
          },
        },
        unreviewFile: {
          useMutation: () => ({
            mutate: mutationSpies.unreviewMutate,
            isPending: false,
            variables: undefined,
          }),
        },
        signOff: {
          useMutation: (options: unknown) => {
            mutationSpies.signOffUnitOptions(options);
            return { mutate: mutationSpies.signOffUnitMutate };
          },
        },
        unreview: {
          useMutation: (options: unknown) => {
            mutationSpies.unreviewUnitOptions(options);
            return { mutate: mutationSpies.unreviewUnitMutate };
          },
        },
      },
    },
  };
});

import {
  decodeReaderUnitStates,
  encodeReaderUnitState,
  signOffReaderUnitStates,
} from "~/lib/reader-index";
import { RepositoryReader } from "./repository-reader";

const monitor = {
  id: "monitor-1",
  pullRequestId: "pr-1",
  repositoryOwner: "reviewduck",
  repositoryName: "hub-app",
  branch: "main",
};

let sequence = 0;
/**
 * Builds one reading-path unit with defaults suited to the text grammar.
 *
 * `snapshotFileId` only names the file entry `makeData` derives for the unit.
 */
function makeUnit(overrides: Partial<ReturnType<typeof baseUnit>> = {}) {
  sequence += 1;
  return { ...baseUnit(sequence), ...overrides };
}

/** The defaults of one reading-path unit. */
function baseUnit(number: number) {
  return {
    id: `unit-${number}`,
    snapshotFileId: `file-${number}`,
    path: `src/unit${number}.ts`,
    name: `unitName${number}`,
    kind: "function",
    status: "pending" as "pending" | "changed" | "waiting" | "signed_off",
    startLine: 1,
    endLine: 3,
    language: "text",
    source: `source of ${number}\nline two\nline three\n`,
    previousSource: null as string | null,
    changeType: "modified",
    changedLineCount: 3,
    changedSinceSignOff: false,
    revisionState: "initial" as "initial" | "new" | "updated" | "unchanged",
    signOffOrigin: "none" as "none" | "current" | "preserved",
    relatedRanges: [] as never[],
    currentBlobId: null,
    previousBlobId: null,
    startByte: 0,
    endByte: 0,
    previousStartByte: null,
    previousEndByte: null,
  };
}

type TestUnit = ReturnType<typeof makeUnit>;

/** The reader index and per-file units a test serves to the reader. */
interface ReaderData {
  snapshot: { id: string; headSha: string; version: number };
  files: Array<{
    id: string;
    path: string;
    previousPath: string | null;
    changeType: string;
    additions: number;
    deletions: number;
    isBinary: boolean;
    skipReason: string | null;
  }>;
  units: TestUnit[];
  fileContexts: Array<Partial<TestUnit> & { path: string }>;
}

/** Wraps plain units in the index and file details the reader loads. */
function makeData(units: TestUnit[]): ReaderData {
  return {
    snapshot: { id: "snapshot-1", headSha: "0000000000", version: 1 },
    units,
    files: [
      ...new Map(
        units.map((unit) => [
          unit.path,
          {
            id: unit.snapshotFileId,
            path: unit.path,
            previousPath: null,
            changeType: unit.changeType,
            additions: 0,
            deletions: 0,
            isBinary: unit.kind === "binary",
            skipReason: null,
          },
        ]),
      ).values(),
    ],
    fileContexts: [],
  };
}

/** Serves one test's data through the mocked reader queries. */
function serve(data: ReaderData) {
  readerQueries.index = {
    snapshot: data.snapshot,
    files: data.files.map((file) => ({
      ...file,
      unitStates: data.units
        .filter((unit) => unit.path === file.path)
        .map((unit) =>
          encodeReaderUnitState({
            ...unit,
            signOffOrigin:
              unit.status === "signed_off" && unit.signOffOrigin === "none"
                ? "current"
                : unit.signOffOrigin,
          }),
        )
        .join(""),
    })),
  };
  readerQueries.files = new Map(
    data.files.map((file) => {
      const context = data.fileContexts.find(
        (candidate) => candidate.path === file.path,
      );
      return [
        file.path,
        {
          units: data.units.filter((unit) => unit.path === file.path),
          context: context
            ? {
                ...baseUnit(0),
                ...context,
                kind: "file",
              }
            : null,
        },
      ];
    }),
  );
}

/** Renders the reader over one test's data. */
function TestReader({ data }: { data: ReaderData }) {
  useState(() => serve(data));
  return <RepositoryReader monitor={monitor as never} />;
}

/**
 * Waits until the open file's units and source are on screen, and the
 * commands registered for them have reached the shortcut bindings.
 */
async function sourceLoaded() {
  await waitFor(() => {
    expect(screen.queryByText(/Loading verified source/)).toBeNull();
  });
  await act(async () => {});
}

/**
 * Mirrors the app-shell wiring so registered reader commands receive real
 * keyboard events during the test.
 */
function ShellHarness({
  children,
  onRegister,
}: {
  children: React.ReactNode;
  onRegister?: (commands: CommandCenterItem[]) => void;
}) {
  const [registered, setRegistered] = useState<CommandCenterItem[][]>([]);
  const register = useCallback(
    (next: CommandCenterItem[]) => {
      onRegister?.(next);
      setRegistered((current) =>
        current.includes(next) ? current : [...current, next],
      );
      return () =>
        setRegistered((current) => current.filter((item) => item !== next));
    },
    [onRegister],
  );
  const commands = registered.flat();
  const pendingShortcut = useCommandCenterBindings({
    commands,
    onOpen: () => {},
    onOpenShortcuts: () => {},
  });
  return (
    <PageCommandCenterProvider
      pendingShortcut={pendingShortcut}
      register={register}
    >
      {children}
    </PageCommandCenterProvider>
  );
}

afterEach(() => {
  cleanup();
  readerQueries.index = undefined;
  readerQueries.error = null;
  readerQueries.indexFetching = false;
  readerQueries.fileFetching = false;
  readerQueries.files = new Map();
  readerQueries.fileErrors = new Map();
  sequence = 0;
  vi.clearAllMocks();
  mutationSpies.signOffIsPending.mockReturnValue(false);
});

describe("RepositoryReader", () => {
  it("renders as a fixed viewport takeover with an always-visible action footer", async () => {
    render(
      <ShellHarness>
        <TestReader data={makeData([makeUnit()])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    expect(document.querySelector(".fixed.inset-0")).not.toBeNull();
    expect(screen.getByRole("button", { name: /sign off/i })).toBeVisible();
    expect(screen.getByRole("button", { name: /previous/i })).toBeVisible();
    expect(screen.getByRole("button", { name: /next/i })).toBeVisible();
    expect(
      screen.getByText("reviewduck/hub-app", { selector: "div" }),
    ).toBeVisible();
  });

  it.each(["deleted", "modified"] as const)(
    "uses the file's %s status when all its reviewed units are deletions",
    async (changeType) => {
      const data = makeData([makeUnit({ changeType: "deleted" })]);
      data.files = data.files.map((file) => ({ ...file, changeType }));
      render(
        <ShellHarness>
          <TestReader data={data} />
        </ShellHarness>,
      );
      await sourceLoaded();

      const notice = screen.queryByText("This file is deleted");
      if (changeType === "deleted") {
        expect(notice).toBeVisible();
      } else {
        expect(notice).not.toBeInTheDocument();
      }
    },
  );

  it("shows the branch while its index loads and offers a retry when it fails", async () => {
    const { rerender } = render(
      <ShellHarness>
        <RepositoryReader monitor={monitor as never} />
      </ShellHarness>,
    );
    expect(
      screen.getByRole("status", { name: "Loading repository reader" }),
    ).toBeVisible();
    expect(screen.getByText("reviewduck/hub-app")).toBeVisible();
    expect(screen.queryByText(/could not be opened/i)).toBeNull();

    readerQueries.error = { message: "Network down" };
    rerender(
      <ShellHarness>
        <RepositoryReader monitor={monitor as never} />
      </ShellHarness>,
    );
    expect(
      screen.getByText("The repository could not be opened"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(readerQueries.refetch).toHaveBeenCalled();
  });

  it("labels the branch with the head sha of the loaded snapshot", async () => {
    const data = makeData([makeUnit()]);
    render(
      <ShellHarness>
        <TestReader
          data={{
            ...data,
            snapshot: {
              id: "snapshot-1",
              headSha: "abcdef1234567890",
              version: 1,
            },
          }}
        />
      </ShellHarness>,
    );
    await sourceLoaded();
    expect(screen.getByText("abcdef1")).toBeVisible();
  });

  it("registers command-center entries for stepping, queue resume, and sign-off", async () => {
    const registrations: CommandCenterItem[][] = [];
    render(
      <ShellHarness onRegister={(commands) => registrations.push(commands)}>
        <TestReader
          data={makeData([
            makeUnit(),
            makeUnit(),
            makeUnit({ status: "signed_off" }),
          ])}
        />
      </ShellHarness>,
    );
    await sourceLoaded();
    expect(registrations.length).toBeGreaterThan(0);
    const ids = registrations.at(-1)?.map(({ id }) => id) ?? [];
    expect(ids).toContain("reader-sign-off");
    expect(ids).toContain("reader-next-file");
    expect(ids).toContain("reader-next-pending");
    // The active unit is unread, so marking unread starts disabled.
    const entries = registrations.at(-1) ?? [];
    expect(
      entries.find(({ id }) => id === "reader-mark-unread")?.disabled,
    ).toBe(true);
  });

  it("creates a compliance rule from a selected source range", async () => {
    const unit = makeUnit({ path: "src/policy.ts", startLine: 10 });
    render(
      <ShellHarness>
        <TestReader data={makeData([unit])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Create compliance rule from line 10",
      }),
    );
    fireEvent.change(screen.getByLabelText("Rule name"), {
      target: { value: "Authorize protected operations" },
    });
    fireEvent.change(screen.getByLabelText("Rule instruction"), {
      target: { value: "Require an authorization check before mutations." },
    });
    fireEvent.change(screen.getByLabelText("Rule path glob"), {
      target: { value: "src/**/*.ts" },
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Create compliance rule from line 12",
      }),
      { shiftKey: true },
    );
    expect(screen.getByText(/lines 10–12/i)).toBeVisible();
    expect(screen.getByLabelText("Rule name")).toHaveValue(
      "Authorize protected operations",
    );
    expect(screen.getByLabelText("Rule instruction")).toHaveValue(
      "Require an authorization check before mutations.",
    );
    expect(screen.getByLabelText("Rule path glob")).toHaveValue("src/**/*.ts");
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    expect(mutationSpies.addRuleMutate).toHaveBeenCalledWith({
      monitorId: monitor.id,
      title: "Authorize protected operations",
      instruction: "Require an authorization check before mutations.",
      pathGlob: "src/**/*.ts",
      scope: "file",
      severity: "medium",
    });
  });

  it("loads units and source only for the open file, then reads the next one ahead", async () => {
    const first = makeUnit({ path: "src/one.ts" });
    const second = makeUnit({ path: "src/two.ts" });
    const third = makeUnit({ path: "src/three.ts" });
    const data = makeData([first, second, third]);
    data.fileContexts = [
      { path: "src/one.ts", id: "context-one", source: "" },
      { path: "src/two.ts", id: "context-two", source: "" },
      { path: "src/three.ts", id: "context-three", source: "" },
    ];
    render(
      <ShellHarness>
        <TestReader data={data} />
      </ShellHarness>,
    );
    await sourceLoaded();

    // The tree lists one.ts, three.ts, two.ts: the open file's units and its
    // context load, and the file after it is read ahead.
    await waitFor(() => {
      expect(readerQueries.fetchFile).toHaveBeenCalledWith(
        expect.objectContaining({ path: "src/three.ts" }),
        expect.anything(),
      );
    });
    /** Lists the paths of each source download, in request order. */
    const loadedPaths = () =>
      sourceHydrationSpies.hydrate.mock.calls.map(([sources]) =>
        sources.map(({ path }) => path),
      );
    await waitFor(() => {
      expect(loadedPaths()).toContainEqual(["src/three.ts"]);
    });
    expect(loadedPaths().flat()).not.toContain("src/two.ts");
    expect(
      loadedPaths().filter((paths) => paths.includes("src/one.ts")),
    ).toEqual([["src/one.ts"], ["src/one.ts"]]);

    fireEvent.click(screen.getByRole("button", { name: /two\.ts/i }));
    await waitFor(() => {
      expect(loadedPaths().flat()).toContain("src/two.ts");
    });
    expect(screen.getByText("src/two.ts", { selector: "div" })).toBeVisible();
  });

  it("shows each file once, groups its units in one card, and steps by file", async () => {
    const first = makeUnit({
      path: "src/a.ts",
      snapshotFileId: "file-a",
      name: "firstMember",
      startLine: 1,
      endLine: 2,
    });
    const second = makeUnit({
      path: "src/a.ts",
      snapshotFileId: "file-a",
      name: "secondMember",
      startLine: 4,
      endLine: 5,
    });
    const third = makeUnit({
      path: "src/b.ts",
      snapshotFileId: "file-b",
      name: "thirdMember",
      source: "third file source\n",
    });
    render(
      <ShellHarness>
        <TestReader data={makeData([first, second, third])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    expect(screen.getAllByRole("button", { name: /a\.ts/i })).toHaveLength(1);
    await waitFor(() => {
      expect(screen.getByText("firstMember")).toBeVisible();
      expect(screen.getByText("secondMember")).toBeVisible();
    });
    expect(screen.getByText(/2 review units · 0\/2 reviewed/i)).toBeVisible();
    fireEvent.keyDown(document, {
      key: "ArrowDown",
      ctrlKey: true,
    });
    // A one-unit file card does not paint a member-name marker.
    expect(await screen.findByText("third file source")).toBeVisible();
    expect(screen.queryByText("firstMember")).toBeNull();
    fireEvent.keyDown(document, { key: "ArrowUp", ctrlKey: true });
    expect(await screen.findByText("firstMember")).toBeVisible();
    expect(await screen.findByText("secondMember")).toBeVisible();
  });

  it("reveals surrounding file context with the PR review shortcuts", async () => {
    const unit = makeUnit({
      path: "src/context.ts",
      source: "focus three\nfocus four",
      startLine: 3,
      endLine: 4,
    });
    const data = makeData([unit]);
    data.fileContexts = [
      {
        path: unit.path,
        id: "file-context-1",
        source:
          "above one\nabove two\nfocus three\nfocus four\nbelow five\nbelow six",
        startLine: 1,
        endLine: 6,
      },
    ];
    render(
      <ShellHarness>
        <TestReader data={data} />
      </ShellHarness>,
    );
    await sourceLoaded();
    expect(screen.queryByText("above one")).toBeNull();
    expect(screen.queryByText("below six")).toBeNull();
    expect(
      screen.getByRole("button", { name: /Show 2 lines above.*Shift\+↑/ }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Show 2 lines below.*Shift\+↓/ }),
    ).toBeVisible();

    fireEvent.keyDown(document, { key: "c" });
    expect(screen.getByText("above one")).toBeVisible();
    expect(screen.getByText("below six")).toBeVisible();
    expect(screen.getByRole("button", { name: /hide context/i })).toBeVisible();

    fireEvent.keyDown(document, { key: "c" });
    expect(screen.queryByText("above one")).toBeNull();
    fireEvent.keyDown(document, { key: "ArrowDown", shiftKey: true });
    expect(screen.queryByText("above one")).toBeNull();
    expect(screen.getByText("below six")).toBeVisible();
  });

  it("signs off every unit in the active file with one mutation", async () => {
    const first = makeUnit({
      path: "src/grouped.ts",
      snapshotFileId: "file-grouped",
    });
    const second = makeUnit({
      path: "src/grouped.ts",
      snapshotFileId: "file-grouped",
    });
    render(
      <ShellHarness>
        <TestReader data={makeData([first, second])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    fireEvent.keyDown(document, { key: "s" });
    expect(mutationSpies.signOffMutate).toHaveBeenCalledWith({
      snapshotFileId: "file-grouped",
      durationSeconds: 0,
    });
    expect(screen.getByText(/2 review units · 2\/2 reviewed/i)).toBeVisible();
    expect(screen.getByRole("button", { name: /return file/i })).toBeDisabled();
    const options = mutationSpies.signOffOptions.mock.calls.at(-1)?.[0] as {
      onSuccess: (result: {
        snapshotFileId: string;
        signedUnitIds: string[];
      }) => void;
    };
    act(() => {
      options.onSuccess({
        snapshotFileId: "file-grouped",
        signedUnitIds: [first.id, second.id],
      });
    });
    expect(screen.getByRole("button", { name: /return file/i })).toBeEnabled();
  });

  it("reads the index again every time the reader opens", async () => {
    render(
      <ShellHarness>
        <TestReader data={makeData([makeUnit()])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    expect(readerQueries.indexOptions).toMatchObject({
      refetchOnMount: "always",
    });
  });

  it("shows sign-offs made elsewhere once the index refreshes", async () => {
    const first = makeUnit({ path: "src/a.ts", snapshotFileId: "file-a" });
    const second = makeUnit({ path: "src/b.ts", snapshotFileId: "file-b" });
    render(
      <ShellHarness>
        <TestReader data={makeData([first, second])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    expect(
      screen.getByRole("listitem", {
        name: "src/b.ts, 0 of 1 review units reviewed",
      }),
    ).toBeVisible();

    const index = readerQueries.index as {
      files: Array<{ id: string; unitStates: string }>;
    };
    act(() => {
      readerQueries.setIndex({
        ...index,
        files: index.files.map((file) =>
          file.id === "file-b"
            ? { ...file, unitStates: signOffReaderUnitStates(file.unitStates) }
            : file,
        ),
      });
    });

    expect(
      screen.getByRole("listitem", {
        name: "src/b.ts, 1 of 1 review units reviewed",
      }),
    ).toBeVisible();
  });

  it("writes a sign-off into the cached index and refreshes it once saved", async () => {
    const unit = makeUnit({ snapshotFileId: "file-cached" });
    readerQueries.indexFetching = true;
    render(
      <ShellHarness>
        <TestReader data={makeData([unit])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    fireEvent.keyDown(document, { key: "s" });

    // The refresh that was running would land over the sign-off, so it is
    // cancelled and the cached index carries the signed state.
    expect(readerQueries.cancelIndex).toHaveBeenCalled();
    /** The statuses the cached index holds for the file. */
    const cachedStates = () =>
      decodeReaderUnitStates(
        (
          readerQueries.index as {
            files: Array<{ id: string; unitStates: string }>;
          }
        ).files.find(({ id }) => id === "file-cached")?.unitStates ?? "",
      ).map(({ status }) => status);
    expect(cachedStates()).toEqual(["signed_off"]);
    expect(readerQueries.invalidateIndex).not.toHaveBeenCalled();

    const options = mutationSpies.signOffOptions.mock.calls.at(-1)?.[0] as {
      onSuccess: (result: {
        snapshotFileId: string;
        signedUnitIds: string[];
      }) => void;
    };
    act(() => {
      options.onSuccess({
        snapshotFileId: "file-cached",
        signedUnitIds: [unit.id],
      });
    });
    expect(cachedStates()).toEqual(["signed_off"]);
    expect(readerQueries.invalidateIndex).toHaveBeenCalledTimes(1);
  });

  it("puts a failed sign-off back in the cached index", async () => {
    const unit = makeUnit({ snapshotFileId: "file-failed" });
    render(
      <ShellHarness>
        <TestReader data={makeData([unit])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    fireEvent.keyDown(document, { key: "s" });
    const options = mutationSpies.signOffOptions.mock.calls.at(-1)?.[0] as {
      onError: (error: Error, input: { snapshotFileId: string }) => void;
    };
    act(() => {
      options.onError(new Error("Saving failed"), {
        snapshotFileId: "file-failed",
      });
    });
    const states = (
      readerQueries.index as { files: Array<{ unitStates: string }> }
    ).files[0]?.unitStates;
    expect(decodeReaderUnitStates(states ?? "")).toEqual([
      expect.objectContaining({ status: "pending" }),
    ]);
    // Nothing was cancelled, so there is nothing to refresh.
    expect(readerQueries.invalidateIndex).not.toHaveBeenCalled();
  });

  it("offers a retry when the open file cannot be loaded", async () => {
    const unit = makeUnit({ path: "src/broken.ts" });
    readerQueries.fileErrors.set("src/broken.ts", {
      message: "Internal server error",
    });
    render(
      <ShellHarness>
        <TestReader data={makeData([unit])} />
      </ShellHarness>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This file could not be opened",
    );
    expect(screen.getByText("Internal server error")).toBeVisible();
    expect(screen.queryByText(/Loading verified source/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(readerQueries.refetchFile).toHaveBeenCalled();
  });

  it("does not restart a file load that is already under way", async () => {
    readerQueries.fileErrors.set("src/slow.ts", { message: "Bad gateway" });
    readerQueries.fileFetching = true;
    render(
      <ShellHarness>
        <TestReader data={makeData([makeUnit({ path: "src/slow.ts" })])} />
      </ShellHarness>,
    );

    const retry = await screen.findByRole("button", { name: /trying again/i });
    expect(retry).toBeDisabled();
    fireEvent.click(retry);
    expect(readerQueries.refetchFile).not.toHaveBeenCalled();
  });

  it("cancels a refresh the reader started before saving the next file", async () => {
    const first = makeUnit({ path: "src/first.ts", snapshotFileId: "file-1" });
    const second = makeUnit({
      path: "src/second.ts",
      snapshotFileId: "file-2",
    });
    readerQueries.indexFetching = true;
    render(
      <ShellHarness>
        <TestReader data={makeData([first, second])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    fireEvent.click(
      screen.getByRole("checkbox", { name: /in src\/first\.ts/i }),
    );
    expect(readerQueries.cancelIndex).toHaveBeenCalledTimes(1);
    const options = mutationSpies.signOffOptions.mock.calls.at(-1)?.[0] as {
      onSuccess: (result: {
        snapshotFileId: string;
        signedUnitIds: string[];
      }) => void;
    };

    // The cancelled refresh has settled by the time the first save lands.
    readerQueries.indexFetching = false;
    act(() => {
      readerQueries.setIndex({ ...(readerQueries.index as object) });
    });
    // The refresh that follows the first save has not been rendered yet when
    // the second file is saved.
    act(() => {
      options.onSuccess({
        snapshotFileId: "file-1",
        signedUnitIds: [first.id],
      });
      fireEvent.click(
        screen.getByRole("checkbox", { name: /in src\/second\.ts/i }),
      );
    });
    expect(readerQueries.invalidateIndex).toHaveBeenCalledTimes(1);
    expect(readerQueries.cancelIndex).toHaveBeenCalledTimes(2);

    act(() => {
      options.onSuccess({
        snapshotFileId: "file-2",
        signedUnitIds: [second.id],
      });
    });
    expect(readerQueries.invalidateIndex).toHaveBeenCalledTimes(2);
  });

  it("keeps the tree's handlers across a sign-off", async () => {
    const panelProps: Array<{ onSelect: unknown; onToggle: unknown }> = [];
    panelSpy.mockImplementation((props) => panelProps.push(props));
    render(
      <ShellHarness>
        <TestReader data={makeData([makeUnit(), makeUnit()])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    const before = panelProps.at(-1);
    fireEvent.keyDown(document, { key: "s" });
    const after = panelProps.at(-1);
    expect(after).not.toBe(before);
    expect(after?.onSelect).toBe(before?.onSelect);
    expect(after?.onToggle).toBe(before?.onToggle);
  });

  it("joins the read-ahead downloads when it advances to that file", async () => {
    const first = makeUnit({ path: "src/a.ts" });
    const second = makeUnit({ path: "src/b.ts" });
    const data = makeData([first, second]);
    data.fileContexts = [
      { path: "src/a.ts", id: "context-a", source: "" },
      { path: "src/b.ts", id: "context-b", source: "" },
    ];
    render(
      <ShellHarness>
        <TestReader data={data} />
      </ShellHarness>,
    );
    await sourceLoaded();
    /** The hydration calls made for one path. */
    const callsFor = (path: string) =>
      sourceHydrationSpies.hydrate.mock.calls.filter(([sources]) =>
        sources.some((source) => source.path === path),
      );
    await waitFor(() => expect(callsFor("src/b.ts")).toHaveLength(1));
    const [readAhead] = callsFor("src/b.ts");

    fireEvent.keyDown(document, { key: "ArrowDown", ctrlKey: true });
    await waitFor(() => expect(callsFor("src/b.ts")).toHaveLength(3));

    expect(readAhead?.[4]?.aborted).toBe(false);
    for (const call of callsFor("src/b.ts").slice(1)) {
      expect(call[2]).toBe(readAhead?.[2]);
    }
  });

  it("keeps a file visibly pending and prevents duplicate submissions", async () => {
    const first = makeUnit({ snapshotFileId: "file-pending" });
    render(
      <ShellHarness>
        <TestReader data={makeData([first])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    fireEvent.keyDown(document, { key: "s" });
    fireEvent.keyDown(document, { key: "s" });
    expect(mutationSpies.signOffMutate).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /return file/i })).toBeDisabled();
  });

  it("saves a second file while the first is still in flight", async () => {
    const first = makeUnit({
      path: "src/first.ts",
      snapshotFileId: "file-first",
    });
    const second = makeUnit({
      path: "src/second.ts",
      snapshotFileId: "file-second",
    });
    render(
      <ShellHarness>
        <TestReader data={makeData([first, second])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    const firstBox = screen.getByRole("checkbox", {
      name: /in src\/first\.ts/i,
    });
    const secondBox = screen.getByRole("checkbox", {
      name: /in src\/second\.ts/i,
    });
    fireEvent.click(firstBox);
    expect(firstBox).toBeDisabled();
    expect(secondBox).toBeEnabled();
    fireEvent.click(secondBox);
    expect(mutationSpies.signOffMutate).toHaveBeenCalledTimes(2);
    expect(mutationSpies.signOffMutate).toHaveBeenLastCalledWith({
      snapshotFileId: "file-second",
      durationSeconds: 0,
    });
    const options = mutationSpies.signOffOptions.mock.calls.at(-1)?.[0] as {
      onError: (
        error: { message: string },
        variables: { snapshotFileId: string },
      ) => void;
    };
    act(() => {
      options.onError(
        { message: "network down" },
        {
          snapshotFileId: "file-first",
        },
      );
    });
    expect(
      screen.getByRole("checkbox", { name: /in src\/first\.ts/i }),
    ).not.toBeChecked();
    expect(
      screen.getByRole("checkbox", { name: /in src\/second\.ts/i }),
    ).toBeChecked();
  });

  /** Two units of one file, so the file card paints a marker per unit. */
  function twoUnitFile(fileId: string) {
    return [
      makeUnit({
        path: "src/pair.ts",
        snapshotFileId: fileId,
        name: "firstMember",
        startLine: 1,
        endLine: 2,
      }),
      makeUnit({
        path: "src/pair.ts",
        snapshotFileId: fileId,
        name: "secondMember",
        startLine: 4,
        endLine: 5,
      }),
    ];
  }

  /** The statuses the cached index holds for one file. */
  function cachedStatuses(fileId: string) {
    return decodeReaderUnitStates(
      (
        readerQueries.index as {
          files: Array<{ id: string; unitStates: string }>;
        }
      ).files.find(({ id }) => id === fileId)?.unitStates ?? "",
    ).map(({ status }) => status);
  }

  it("signs off one unit of a file from its marker and takes it back", async () => {
    const [first, second] = twoUnitFile("file-pair");
    if (!first || !second) throw new Error("expected two units");
    render(
      <ShellHarness>
        <TestReader data={makeData([first, second])} />
      </ShellHarness>,
    );
    await sourceLoaded();

    fireEvent.click(
      await screen.findByRole("button", { name: "Sign off secondMember" }),
    );
    expect(mutationSpies.signOffUnitMutate).toHaveBeenCalledWith({
      unitId: second.id,
      durationSeconds: 0,
    });
    expect(cachedStatuses("file-pair")).toEqual(["pending", "signed_off"]);
    expect(mutationSpies.signOffMutate).not.toHaveBeenCalled();

    const signOff = mutationSpies.signOffUnitOptions.mock.calls.at(-1)?.[0] as {
      onSuccess: (result: unknown, input: { unitId: string }) => void;
    };
    act(() => signOff.onSuccess({}, { unitId: second.id }));
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Mark secondMember as not reviewed",
      }),
    );
    expect(mutationSpies.unreviewUnitMutate).toHaveBeenCalledWith({
      unitId: second.id,
    });
    expect(cachedStatuses("file-pair")).toEqual(["pending", "pending"]);
  });

  it("puts a unit back when its sign-off fails", async () => {
    const [first, second] = twoUnitFile("file-pair-failed");
    if (!first || !second) throw new Error("expected two units");
    render(
      <ShellHarness>
        <TestReader data={makeData([first, second])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    fireEvent.click(
      await screen.findByRole("button", { name: "Sign off firstMember" }),
    );
    expect(cachedStatuses("file-pair-failed")).toEqual([
      "signed_off",
      "pending",
    ]);
    const signOff = mutationSpies.signOffUnitOptions.mock.calls.at(-1)?.[0] as {
      onError: (error: Error, input: { unitId: string }) => void;
    };
    act(() =>
      signOff.onError(new Error("Saving failed"), { unitId: first.id }),
    );
    expect(cachedStatuses("file-pair-failed")).toEqual(["pending", "pending"]);
  });

  it("signs off the unit being read with Enter and takes it back with Mod+U", async () => {
    const [first, second] = twoUnitFile("file-pair-keys");
    if (!first || !second) throw new Error("expected two units");
    render(
      <ShellHarness>
        <TestReader data={makeData([first, second])} />
      </ShellHarness>,
    );
    await sourceLoaded();

    fireEvent.keyDown(document, { key: "Enter" });
    expect(mutationSpies.signOffUnitMutate).toHaveBeenLastCalledWith({
      unitId: first.id,
      durationSeconds: 0,
    });
    expect(cachedStatuses("file-pair-keys")).toEqual(["signed_off", "pending"]);
    const signOff = mutationSpies.signOffUnitOptions.mock.calls.at(-1)?.[0] as {
      onSuccess: (result: unknown, input: { unitId: string }) => void;
    };
    act(() => signOff.onSuccess({}, { unitId: first.id }));
    await act(async () => {});

    // The next stroke moves on to the unit after it.
    fireEvent.keyDown(document, { key: "Enter" });
    expect(mutationSpies.signOffUnitMutate).toHaveBeenLastCalledWith({
      unitId: second.id,
      durationSeconds: 0,
    });
    act(() => signOff.onSuccess({}, { unitId: second.id }));
    await act(async () => {});

    fireEvent.keyDown(document, { key: "u", ctrlKey: true });
    expect(mutationSpies.unreviewUnitMutate).toHaveBeenLastCalledWith({
      unitId: second.id,
    });
    expect(cachedStatuses("file-pair-keys")).toEqual(["signed_off", "pending"]);
  });

  it("signs off the next unit on a second Enter while the first still saves", async () => {
    const [first, second] = twoUnitFile("file-pair-fast");
    if (!first || !second) throw new Error("expected two units");
    const registrations: CommandCenterItem[][] = [];
    render(
      <ShellHarness onRegister={(commands) => registrations.push(commands)}>
        <TestReader data={makeData([first, second])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    mutationSpies.signOffUnitMutate.mockClear();

    fireEvent.keyDown(document, { key: "Enter" });
    fireEvent.keyDown(document, { key: "Enter" });

    expect(
      mutationSpies.signOffUnitMutate.mock.calls.map(([input]) => input.unitId),
    ).toEqual([first.id, second.id]);
    expect(cachedStatuses("file-pair-fast")).toEqual([
      "signed_off",
      "signed_off",
    ]);
    await act(async () => {});
    expect(
      registrations.at(-1)?.find(({ id }) => id === "reader-sign-off-unit")
        ?.disabled,
    ).toBe(true);
  });

  it("reads units top to bottom and brings the next one into view", async () => {
    const lower = makeUnit({
      path: "src/order.ts",
      snapshotFileId: "file-order",
      name: "lowerMember",
      startLine: 4,
      endLine: 5,
    });
    const upper = makeUnit({
      path: "src/order.ts",
      snapshotFileId: "file-order",
      name: "upperMember",
      startLine: 1,
      endLine: 2,
    });
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      render(
        <ShellHarness>
          <TestReader data={makeData([lower, upper])} />
        </ShellHarness>,
      );
      await sourceLoaded();
      await waitFor(() => {
        expect(
          document.querySelector(`[data-review-unit-start="${upper.id}"]`),
        ).toHaveAttribute("aria-current", "true");
      });
      expect(
        document.querySelector(`[data-review-unit-start="${lower.id}"]`),
      ).not.toHaveAttribute("aria-current");

      fireEvent.keyDown(document, { key: "Enter" });
      expect(mutationSpies.signOffUnitMutate).toHaveBeenLastCalledWith({
        unitId: upper.id,
        durationSeconds: 0,
      });
      await waitFor(() => {
        expect(
          document.querySelector(`[data-review-unit-start="${lower.id}"]`),
        ).toHaveAttribute("aria-current", "true");
      });
      expect(scrollIntoView).toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  it("undoes past sign-offs that no longer stand and keeps one whose return failed", async () => {
    const [first, second] = twoUnitFile("file-pair-undo");
    if (!first || !second) throw new Error("expected two units");
    const registrations: CommandCenterItem[][] = [];
    render(
      <ShellHarness onRegister={(commands) => registrations.push(commands)}>
        <TestReader data={makeData([first, second])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    /** Whether the undo command is offered. */
    const undoDisabled = () =>
      registrations.at(-1)?.find(({ id }) => id === "reader-undo-unit")
        ?.disabled;
    expect(undoDisabled()).toBe(true);

    fireEvent.keyDown(document, { key: "Enter" });
    const signOff = mutationSpies.signOffUnitOptions.mock.calls.at(-1)?.[0] as {
      onSuccess: (result: unknown, input: { unitId: string }) => void;
      onError: (error: Error, input: { unitId: string }) => void;
    };
    act(() => signOff.onSuccess({}, { unitId: first.id }));
    await act(async () => {});
    fireEvent.keyDown(document, { key: "Enter" });
    act(() =>
      signOff.onError(new Error("Saving failed"), { unitId: second.id }),
    );
    await act(async () => {});
    expect(cachedStatuses("file-pair-undo")).toEqual(["signed_off", "pending"]);
    expect(undoDisabled()).toBe(false);

    // The failed sign-off is skipped, and the first unit goes back.
    fireEvent.keyDown(document, { key: "u", ctrlKey: true });
    expect(mutationSpies.unreviewUnitMutate).toHaveBeenLastCalledWith({
      unitId: first.id,
    });
    const unreview = mutationSpies.unreviewUnitOptions.mock.calls.at(
      -1,
    )?.[0] as {
      onError: (error: Error, input: { unitId: string }) => void;
    };
    act(() =>
      unreview.onError(new Error("Saving failed"), { unitId: first.id }),
    );
    await act(async () => {});
    expect(cachedStatuses("file-pair-undo")).toEqual(["signed_off", "pending"]);

    // The return failed, so the stroke still reaches the signed unit.
    mutationSpies.unreviewUnitMutate.mockClear();
    fireEvent.keyDown(document, { key: "u", ctrlKey: true });
    expect(mutationSpies.unreviewUnitMutate).toHaveBeenCalledWith({
      unitId: first.id,
    });
  });

  it("returns every reviewed unit in a file to review together", async () => {
    const unit = makeUnit({
      status: "signed_off",
      snapshotFileId: "file-reviewed",
    });
    const registrations: CommandCenterItem[][] = [];
    render(
      <ShellHarness onRegister={(commands) => registrations.push(commands)}>
        <TestReader data={makeData([unit])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    const command = registrations
      .at(-1)
      ?.find(({ id }) => id === "reader-mark-unread");
    expect(command?.disabled).toBe(false);
    command?.onSelect();
    expect(mutationSpies.unreviewMutate).toHaveBeenCalledWith({
      snapshotFileId: "file-reviewed",
    });
  });

  it("focuses the path search with the search stroke and clears it on Escape", async () => {
    render(
      <ShellHarness>
        <TestReader
          data={makeData([makeUnit(), makeUnit({ name: "needle" })])}
        />
      </ShellHarness>,
    );
    await sourceLoaded();
    fireEvent.keyDown(document, { key: "f" });
    const search = screen.getByLabelText("Find a file");
    await waitFor(() => {
      expect(search).toHaveFocus();
    });
    fireEvent.change(search, { target: { value: "zzz-no-match" } });
    expect(screen.getByText(/No repository files match/)).toBeVisible();
    fireEvent.keyDown(search, { key: "Escape" });
    await waitFor(() => {
      expect(search).not.toHaveFocus();
    });
    expect(search).toHaveValue("");
    expect(screen.queryByText(/No repository files match/)).toBeNull();
  });

  it("toggles the review path panel with the panel stroke", async () => {
    render(
      <ShellHarness>
        <TestReader data={makeData([makeUnit()])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    expect(screen.getByLabelText("Find a file")).toBeVisible();
    fireEvent.keyDown(document, { key: "b", ctrlKey: true });
    expect(screen.queryByLabelText("Find a file")).toBeNull();
    fireEvent.keyDown(document, { key: "b", ctrlKey: true });
    expect(screen.getByLabelText("Find a file")).toBeVisible();
  });

  it("shows the previous revision when the unit carries one", async () => {
    const user = userEvent.setup();
    render(
      <ShellHarness>
        <TestReader
          data={makeData([
            makeUnit({ previousSource: "old source line\n", startLine: 7 }),
          ])}
        />
      </ShellHarness>,
    );
    await sourceLoaded();
    await user.click(
      screen.getByRole("button", { name: /previous revision/i }),
    );
    expect(screen.getByText("old source line")).toBeVisible();
    expect(screen.getByText("7")).toBeInTheDocument();
    expect(screen.queryByText(/source of/)).toBeNull();
  });

  it("marks every unit of a file card in the previous revision", async () => {
    const user = userEvent.setup();
    const first = makeUnit({
      path: "src/pair.ts",
      snapshotFileId: "file-pair",
      name: "olderFirst",
      previousSource: "old first\nold first two\n",
      startLine: 1,
      endLine: 2,
    });
    const second = makeUnit({
      path: "src/pair.ts",
      snapshotFileId: "file-pair",
      name: "olderSecond",
      previousSource: "old second\n",
      startLine: 4,
      endLine: 4,
    });
    render(
      <ShellHarness>
        <TestReader data={makeData([first, second])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    await user.click(
      screen.getByRole("button", { name: /previous revision/i }),
    );
    expect(screen.getByText("old first")).toBeVisible();
    expect(screen.getByText("old second")).toBeVisible();
    expect(screen.getByText("olderFirst")).toBeVisible();
    expect(screen.getByText("olderSecond")).toBeVisible();
  });

  it("renders the completion state when no readable units exist", async () => {
    render(
      <ShellHarness>
        <TestReader data={makeData([])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    expect(screen.getByText("No reviewable source units")).toBeVisible();
  });

  it("keeps the sign-off stroke inert while typing in the path search", async () => {
    const user = userEvent.setup();
    render(
      <ShellHarness>
        <TestReader data={makeData([makeUnit()])} />
      </ShellHarness>,
    );
    await sourceLoaded();
    await user.click(screen.getByLabelText("Find a file"));
    await user.type(screen.getByLabelText("Find a file"), "s");
    expect(mutationSpies.signOffMutate).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Find a file")).toHaveValue("s");
  });

  it("opens on the first unread file in the order the path panel shows", async () => {
    const later = makeUnit({ path: "src/b.ts", snapshotFileId: "file-b" });
    const read = makeUnit({
      path: "src/a.ts",
      snapshotFileId: "file-a",
      status: "signed_off",
    });
    const first = makeUnit({ path: "src/a2.ts", snapshotFileId: "file-a2" });
    const data = makeData([later, read, first]);
    data.files = ["file-a", "file-a2", "file-b"].map(
      (id) => data.files.find((file) => file.id === id) as never,
    );
    render(
      <ShellHarness>
        <TestReader data={data} />
      </ShellHarness>,
    );
    await sourceLoaded();

    expect(screen.getByText("src/a2.ts", { selector: "div" })).toBeVisible();
    expect(screen.getByText(/File 2\/3/)).toBeVisible();
  });

  it("moves on to the next unread file after signing one off", async () => {
    const first = makeUnit({ path: "src/first.ts", snapshotFileId: "file-1" });
    const read = makeUnit({
      path: "src/read.ts",
      snapshotFileId: "file-2",
      status: "signed_off",
    });
    const third = makeUnit({ path: "src/third.ts", snapshotFileId: "file-3" });
    render(
      <ShellHarness>
        <TestReader data={makeData([first, read, third])} />
      </ShellHarness>,
    );
    await sourceLoaded();

    fireEvent.click(screen.getByRole("button", { name: /sign off/i }));

    expect(mutationSpies.signOffMutate).toHaveBeenCalledWith({
      snapshotFileId: "file-1",
      durationSeconds: 0,
    });
    expect(screen.getByText("src/third.ts", { selector: "div" })).toBeVisible();
  });

  it("sizes the open file by its lines, not by changed lines", async () => {
    render(
      <ShellHarness>
        <TestReader data={makeData([makeUnit()])} />
      </ShellHarness>,
    );
    await sourceLoaded();

    expect(
      screen.getByText("Reviewing 1 individual unit in this card · 3 lines"),
    ).toBeVisible();
    expect(screen.queryByText(/changed line/)).not.toBeInTheDocument();
  });

  it("is the page's main landmark and keeps the shell behind it out of reach", async () => {
    const { unmount } = render(
      <div>
        <nav aria-label="Shell navigation">
          <a href="/pullrequests">Pull requests</a>
        </nav>
        <div>
          <ShellHarness>
            <TestReader data={makeData([makeUnit()])} />
          </ShellHarness>
        </div>
      </div>,
    );
    await sourceLoaded();

    expect(
      screen.getByRole("main", { name: "Repository reader" }),
    ).toBeVisible();
    const shellNavigation = screen.getByRole("navigation", {
      hidden: true,
      name: "Shell navigation",
    });
    expect(shellNavigation).toHaveAttribute("inert");

    unmount();
    expect(shellNavigation).not.toHaveAttribute("inert");
  });

  it("keeps the review path closed on a phone until asked for", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    try {
      const user = userEvent.setup();
      render(
        <ShellHarness>
          <TestReader data={makeData([makeUnit()])} />
        </ShellHarness>,
      );
      await sourceLoaded();

      const toggle = screen.getByRole("button", { name: /Show review path/ });
      expect(document.querySelector("aside")).toHaveClass("max-md:hidden");

      await user.click(toggle);
      expect(
        screen.getByRole("button", { name: /Hide review path/ }),
      ).toBeVisible();
      expect(document.querySelector("aside")).not.toHaveClass("max-md:hidden");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
