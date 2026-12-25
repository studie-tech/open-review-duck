// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewFileEntries, reviewFolderAction } from "~/lib/review-files";
import { ReviewFilesPanel } from "./review-files-panel";

afterEach(() => {
  cleanup();
  HTMLElement.prototype.scrollIntoView = undefined as never;
});

const files = reviewFileEntries(
  [
    {
      id: "changed-file",
      path: "src/review/workspace.ts",
      previousPath: null,
      changeType: "modified",
      additions: 9,
      deletions: 2,
      isBinary: false,
      skipReason: null,
    },
    {
      id: "binary-file",
      path: "public/duck.png",
      previousPath: null,
      changeType: "modified",
      additions: 0,
      deletions: 0,
      isBinary: true,
      skipReason: null,
    },
  ],
  [
    {
      id: "reviewed",
      path: "src/review/workspace.ts",
      status: "signed_off",
      revisionState: "unchanged",
    },
    {
      id: "updated",
      path: "src/review/workspace.ts",
      status: "changed",
      revisionState: "updated",
    },
  ],
);

/** Stable no-op handler so a re-render hands the panel the same props. */
function noop() {}

/** A folder with nested work, an empty file, and an unrelated sibling. */
function folderFiles(status = "pending") {
  const paths = [
    "src/review/one.ts",
    "src/review/nested/two.ts",
    "src/review/empty.png",
    "docs/readme.md",
  ];
  return reviewFileEntries(
    paths.map((path) => ({
      previousPath: null,
      changeType: "modified",
      additions: 1,
      deletions: 0,
      skipReason: null,
      id: path,
      path,
      isBinary: path.endsWith(".png"),
    })),
    paths
      .filter((path) => !path.endsWith(".png"))
      .map((path) => ({
        id: path,
        path,
        status,
        revisionState: "unchanged" as const,
      })),
  );
}

describe("folder review checkboxes", () => {
  it("checks nested files in one action without expanding a closed folder or opening a file", async () => {
    const onToggleFolder = vi.fn();
    const onSelect = vi.fn();
    const onToggle = vi.fn();
    const user = userEvent.setup();
    render(
      <ReviewFilesPanel
        files={folderFiles()}
        search=""
        onSelect={onSelect}
        onToggle={onToggle}
        onToggleFolder={onToggleFolder}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Collapse review" }));
    await user.click(
      screen.getByRole("checkbox", {
        name: "Sign off 2 review units in folder src/review.",
      }),
    );
    const [path, descendants] = onToggleFolder.mock.calls[0] ?? [];
    expect(path).toBe("src/review");
    expect(reviewFolderAction(descendants).unitIds).toEqual([
      "src/review/nested/two.ts",
      "src/review/one.ts",
    ]);
    expect(
      screen.getByRole("button", { name: "Expand review" }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(onSelect).not.toHaveBeenCalled();
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("shows partial progress and preserves waiting units", () => {
    const entries = folderFiles();
    const partial = reviewFileEntries(
      entries,
      entries
        .flatMap((file) => file.units)
        .map((unit) => ({
          ...unit,
          status: unit.path.includes("nested") ? "waiting" : unit.status,
        })),
    );
    render(
      <ReviewFilesPanel
        files={partial}
        search=""
        onSelect={noop}
        onToggle={noop}
        onToggleFolder={noop}
      />,
    );
    const folder = screen.getByRole("checkbox", {
      name: "Sign off 1 review unit in folder src/review. 1 unit stays waiting for a response.",
    });
    expect(folder).toBePartiallyChecked();
    expect(folder).toBeEnabled();
    expect(
      screen.getByRole("checkbox", { name: /in folder src\/review\/nested\./ }),
    ).toBeDisabled();
  });

  it.each(["click", "Space"])(
    "keeps the native mixed state after %s signs off a folder with waiting units",
    async (activation) => {
      const entries = folderFiles();
      const user = userEvent.setup();
      /** Applies the folder sign-off while preserving its waiting descendant. */
      function WaitingFolderHarness() {
        const [signedIds, setSignedIds] = useState(new Set<string>());
        const current = reviewFileEntries(
          entries,
          entries.flatMap((file) =>
            file.units.map((unit) => ({
              ...unit,
              status: unit.path.includes("nested")
                ? "waiting"
                : signedIds.has(unit.id)
                  ? "signed_off"
                  : "pending",
            })),
          ),
        );
        return (
          <ReviewFilesPanel
            files={current}
            search=""
            onSelect={noop}
            onToggle={noop}
            onToggleFolder={(_path, descendants) =>
              setSignedIds(new Set(reviewFolderAction(descendants).unitIds))
            }
          />
        );
      }
      render(<WaitingFolderHarness />);
      const folder = screen.getByRole("checkbox", {
        name: "Sign off 1 review unit in folder src/review. 1 unit stays waiting for a response.",
      });
      expect(folder).toBePartiallyChecked();
      if (activation === "click") await user.click(folder);
      else {
        folder.focus();
        await user.keyboard(" ");
      }
      expect(folder).toHaveAccessibleName(
        "Sign off 0 review units in folder src/review. 1 unit stays waiting for a response.",
      );
      expect(folder).toBeDisabled();
      expect(folder).toBePartiallyChecked();
    },
  );

  it("returns a completed folder with Space and keeps its outline folded", async () => {
    const onToggleFolder = vi.fn();
    const user = userEvent.setup();
    render(
      <ReviewFilesPanel
        files={folderFiles("signed_off")}
        search=""
        onSelect={noop}
        onToggle={noop}
        onToggleFolder={onToggleFolder}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Collapse review" }));
    const checkbox = screen.getByRole("checkbox", {
      name: "Return 2 review units in folder src/review.",
    });
    expect(checkbox).toBeChecked();
    checkbox.focus();
    await user.keyboard(" ");
    expect(reviewFolderAction(onToggleFolder.mock.calls[0]?.[1])).toEqual({
      reviewed: true,
      unitIds: ["src/review/nested/two.ts", "src/review/one.ts"],
    });
    expect(
      screen.getByRole("button", { name: "Expand review" }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("disables ancestors of saving files while keeping other folders available", () => {
    render(
      <ReviewFilesPanel
        files={folderFiles()}
        search=""
        pendingFileIds={new Set(["src/review/nested/two.ts"])}
        onSelect={noop}
        onToggle={noop}
        onToggleFolder={noop}
      />,
    );
    expect(
      screen.getByRole("checkbox", { name: /in folder src\./ }),
    ).toBeDisabled();
    expect(
      screen.getByRole("checkbox", { name: /in folder src\/review\./ }),
    ).toBeDisabled();
    expect(
      screen.getByRole("checkbox", { name: /in folder docs\./ }),
    ).toBeEnabled();
  });

  it("limits a folder decision to files matching the current search", async () => {
    const onToggleFolder = vi.fn();
    const user = userEvent.setup();
    render(
      <ReviewFilesPanel
        files={folderFiles()}
        search="one.ts"
        onSelect={noop}
        onToggle={noop}
        onToggleFolder={onToggleFolder}
      />,
    );
    await user.click(
      screen.getByRole("checkbox", {
        name: "Sign off 1 review unit in folder src/review.",
      }),
    );
    expect(
      onToggleFolder.mock.calls[0]?.[1].map(
        (file: { path: string }) => file.path,
      ),
    ).toEqual(["src/review/one.ts"]);
  });
});

describe("ReviewFilesPanel", () => {
  it("keeps To review selected and does not scroll back to the selection during background updates", async () => {
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const props = {
      files,
      search: "",
      selectedPath: "public/duck.png",
      onSelect: vi.fn(),
      onToggle: vi.fn(),
    };
    const { rerender } = render(<ReviewFilesPanel {...props} />);
    await userEvent.click(screen.getByRole("button", { name: "To review" }));
    const calls = scrollIntoView.mock.calls.length;
    rerender(<ReviewFilesPanel {...props} files={[...files]} />);
    expect(screen.getByRole("button", { name: "To review" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(calls);
  });

  it("does not pull the sidebar back when another folder is collapsed", async () => {
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    render(
      <ReviewFilesPanel
        files={files}
        search=""
        selectedPath="public/duck.png"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );
    scrollIntoView.mockClear();
    await userEvent.click(
      screen.getByRole("button", { name: "Collapse review" }),
    );
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("shows folder progress, revision attention, and zero-unit files", () => {
    render(
      <ReviewFilesPanel
        files={files}
        search=""
        selectedPath="src/review/workspace.ts"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    expect(screen.getByRole("list", { name: "Changed files" })).toBeVisible();
    expect(screen.getAllByText("1/2")).not.toHaveLength(0);
    expect(screen.queryByText("1/2 reviewed")).not.toBeInTheDocument();
    expect(screen.queryByText("No review units")).not.toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", {
        name: /Sign off 2 review units in src\/review\/workspace.ts/i,
      }),
    ).toBePartiallyChecked();
  });

  it("marks deleted files with a strikethrough name and Deleted chip", () => {
    render(
      <ReviewFilesPanel
        files={reviewFileEntries(
          [
            {
              id: "deleted-file",
              path: "app/src/app/welcome/page.tsx",
              previousPath: null,
              changeType: "deleted",
              additions: 0,
              deletions: 8,
              isBinary: false,
              skipReason: null,
            },
          ],
          [
            {
              id: "gone",
              path: "app/src/app/welcome/page.tsx",
              status: "pending",
              revisionState: "unchanged",
            },
          ],
        )}
        search=""
        selectedPath="app/src/app/welcome/page.tsx"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    expect(screen.getByText("page.tsx")).toHaveClass("line-through");
    expect(screen.getByText("Deleted")).toBeVisible();
    expect(
      screen.getByRole("listitem", {
        name: "app/src/app/welcome/page.tsx, deleted, 0 of 1 review units reviewed",
      }),
    ).toBeVisible();
  });

  it("keeps added files on one line without an Added label", () => {
    render(
      <ReviewFilesPanel
        files={reviewFileEntries(
          [
            {
              id: "added-file",
              path: "src/review/constants.ts",
              previousPath: null,
              changeType: "added",
              additions: 4,
              deletions: 0,
              isBinary: false,
              skipReason: null,
            },
          ],
          [
            {
              id: "fresh",
              path: "src/review/constants.ts",
              status: "pending",
              revisionState: "new",
            },
          ],
        )}
        search=""
        selectedPath="src/review/constants.ts"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    expect(screen.getByText("constants.ts")).toBeVisible();
    expect(screen.getAllByText("0/1").length).toBeGreaterThan(0);
    expect(screen.queryByText(/^added$/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole("listitem", {
        name: "src/review/constants.ts, 0 of 1 review units reviewed",
      }).firstElementChild,
    ).toHaveClass("items-center", "py-1.5");
  });

  it("disables only the checkboxes of files whose save is in flight", () => {
    const saving = reviewFileEntries(
      [
        {
          id: "file-a",
          path: "src/a.ts",
          previousPath: null,
          changeType: "modified",
          additions: 1,
          deletions: 0,
          isBinary: false,
          skipReason: null,
        },
        {
          id: "file-b",
          path: "src/b.ts",
          previousPath: null,
          changeType: "modified",
          additions: 1,
          deletions: 0,
          isBinary: false,
          skipReason: null,
        },
      ],
      [
        {
          id: "a-unit",
          path: "src/a.ts",
          status: "pending",
          revisionState: "unchanged",
        },
        {
          id: "b-unit",
          path: "src/b.ts",
          status: "pending",
          revisionState: "unchanged",
        },
      ],
    );
    render(
      <ReviewFilesPanel
        files={saving}
        search=""
        pendingFileIds={new Set(["file-a"])}
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("checkbox", { name: /in src\/a\.ts/i }),
    ).toBeDisabled();
    expect(
      screen.getByRole("checkbox", { name: /in src\/b\.ts/i }),
    ).toBeEnabled();
  });

  it("keeps opening a file separate from signing it off", async () => {
    const onSelect = vi.fn();
    const onToggle = vi.fn();
    const user = userEvent.setup();
    render(
      <ReviewFilesPanel
        files={files}
        search=""
        selectedPath="src/review/workspace.ts"
        onSelect={onSelect}
        onToggle={onToggle}
      />,
    );

    await user.click(screen.getByRole("button", { name: /workspace\.ts/i }));
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: "changed-file" }),
    );
    expect(onToggle).not.toHaveBeenCalled();

    await user.click(
      screen.getByRole("checkbox", {
        name: /Sign off 2 review units in src\/review\/workspace.ts/i,
      }),
    );
    expect(onToggle).toHaveBeenCalledWith(
      expect.objectContaining({ id: "changed-file" }),
    );
  });

  it("keeps the sign-off checkbox inside its control so focusing it cannot scroll the workspace", async () => {
    const user = userEvent.setup();
    render(
      <ReviewFilesPanel
        files={files}
        search=""
        selectedPath="src/review/workspace.ts"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    const checkbox = screen.getByRole("checkbox", {
      name: /Sign off 2 review units in src\/review\/workspace.ts/i,
    });
    expect(checkbox.closest("label")).toHaveClass(
      "relative",
      "overflow-hidden",
    );

    const mouseDown = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    });
    checkbox.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);

    await user.click(checkbox);
    expect(checkbox).not.toHaveFocus();
  });

  it("filters the tree from a single All / To review / Changed row", async () => {
    const user = userEvent.setup();
    const signedOff = reviewFileEntries(
      [
        ...files.map((file) => ({
          id: file.id,
          path: file.path,
          previousPath: file.previousPath,
          changeType: file.changeType,
          additions: file.additions,
          deletions: file.deletions,
          isBinary: file.isBinary,
          skipReason: file.skipReason,
        })),
        {
          id: "done-file",
          path: "src/done.ts",
          previousPath: null,
          changeType: "modified",
          additions: 1,
          deletions: 0,
          isBinary: false,
          skipReason: null,
        },
      ],
      [
        {
          id: "reviewed",
          path: "src/review/workspace.ts",
          status: "signed_off",
          revisionState: "unchanged",
        },
        {
          id: "updated",
          path: "src/review/workspace.ts",
          status: "changed",
          revisionState: "updated",
        },
        {
          id: "done",
          path: "src/done.ts",
          status: "signed_off",
          revisionState: "unchanged",
        },
      ],
    );
    render(
      <ReviewFilesPanel
        files={signedOff}
        search=""
        selectedPath="src/review/workspace.ts"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    const group = screen.getByRole("group", { name: "Filter files" });
    expect(group).toHaveClass("flex", "flex-1");
    expect(group).not.toHaveClass("flex-col");
    expect(group.querySelectorAll("button.flex-1")).toHaveLength(3);
    expect(
      screen.queryByRole("button", { name: "Reviewed" }),
    ).not.toBeInTheDocument();

    const all = screen.getByRole("button", { name: "All" });
    const needsReview = screen.getByRole("button", { name: "To review" });
    expect(all).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("done.ts")).toBeVisible();

    await user.click(needsReview);
    expect(needsReview).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("workspace.ts")).toBeVisible();
    expect(screen.queryByText("done.ts")).not.toBeInTheDocument();
    expect(screen.queryByText("No review units")).not.toBeInTheDocument();

    const changed = screen.getByRole("button", { name: "Changed: 1 file" });
    await user.click(changed);
    expect(changed).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("workspace.ts")).toBeVisible();
    expect(screen.queryByText("done.ts")).not.toBeInTheDocument();
  });

  it("offers the changed-file filter only once a later revision changed something", () => {
    render(
      <ReviewFilesPanel
        files={folderFiles()}
        search=""
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "All" })).toBeVisible();
    expect(screen.getByRole("button", { name: "To review" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /^Changed/ }),
    ).not.toBeInTheDocument();
  });

  it("keeps a clicked file out of keyboard focus so the arrows keep scrolling the code", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <ReviewFilesPanel
        files={files}
        search=""
        selectedPath="src/review/workspace.ts"
        onSelect={onSelect}
        onToggle={vi.fn()}
      />,
    );

    const file = screen.getByRole("button", { name: /workspace\.ts/i });
    await user.click(file);
    expect(onSelect).toHaveBeenCalledOnce();
    expect(file).not.toHaveFocus();
    onSelect.mockClear();
    await user.keyboard("{ArrowUp}{ArrowDown}");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("is one Tab stop that starts on the open file and keeps checkboxes out of the sequence", () => {
    render(
      <ReviewFilesPanel
        files={files}
        search=""
        selectedPath="src/review/workspace.ts"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    const tree = screen.getByRole("list", { name: "Changed files" });
    const stops = [
      ...tree.querySelectorAll<HTMLElement>("button, input"),
    ].filter((control) => control.tabIndex >= 0);
    expect(stops).toEqual([
      screen.getByRole("button", { name: /workspace\.ts/i }),
    ]);
    expect(tree).toHaveAccessibleDescription(/arrow keys/i);
  });

  it("walks rows with the arrow keys without letting them scroll the code", async () => {
    const user = userEvent.setup();
    const workspace = vi.fn();
    document.addEventListener("keydown", workspace);
    try {
      render(
        <ReviewFilesPanel
          files={files}
          search=""
          selectedPath="src/review/workspace.ts"
          onSelect={vi.fn()}
          onToggle={vi.fn()}
        />,
      );

      const file = screen.getByRole("button", { name: /workspace\.ts/i });
      file.focus();
      await user.keyboard("{ArrowUp}");
      const folder = screen.getByRole("button", { name: "Collapse review" });
      expect(folder).toHaveFocus();
      expect(folder).toHaveAttribute("tabindex", "0");
      expect(file).toHaveAttribute("tabindex", "-1");
      await user.keyboard("{ArrowDown}");
      expect(file).toHaveFocus();
      expect(workspace).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", workspace);
    }
  });

  it("releases keyboard focus from the tree when a row is clicked", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <ReviewFilesPanel
        files={files}
        search=""
        selectedPath="src/review/workspace.ts"
        onSelect={onSelect}
        onToggle={vi.fn()}
      />,
    );

    screen.getByRole("button", { name: /workspace\.ts/i }).focus();
    await user.click(screen.getByRole("button", { name: /duck\.png/i }));

    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ path: "public/duck.png" }),
    );
    expect(document.body).toHaveFocus();
  });

  it("signs off the focused file with Space instead of opening it", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onToggle = vi.fn();
    render(
      <ReviewFilesPanel
        files={files}
        search=""
        selectedPath="src/review/workspace.ts"
        onSelect={onSelect}
        onToggle={onToggle}
      />,
    );

    screen.getByRole("button", { name: /workspace\.ts/i }).focus();
    await user.keyboard(" ");
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onToggle).toHaveBeenCalledWith(
      expect.objectContaining({ id: "changed-file" }),
    );
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("scrolls the selected file row into view when selectedPath changes", async () => {
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const { rerender } = render(
      <ReviewFilesPanel
        files={files}
        search=""
        selectedPath="public/duck.png"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    const workspace = screen
      .getByRole("button", { name: /workspace\.ts/i })
      .closest("[data-review-file-path]");
    expect(workspace).toBeInstanceOf(HTMLElement);
    scrollIntoView.mockClear();

    rerender(
      <ReviewFilesPanel
        files={files}
        search=""
        selectedPath="src/review/workspace.ts"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect(scrollIntoView.mock.instances).toContain(workspace);
  });

  it("expands collapsed ancestors so the selected file can scroll into view", async () => {
    const user = userEvent.setup();
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const { rerender } = render(
      <ReviewFilesPanel
        files={files}
        search=""
        selectedPath="public/duck.png"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Collapse review" }));
    expect(
      screen.queryByRole("button", { name: /workspace\.ts/i }),
    ).not.toBeInTheDocument();
    scrollIntoView.mockClear();

    rerender(
      <ReviewFilesPanel
        files={files}
        search=""
        selectedPath="src/review/workspace.ts"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    const workspace = screen
      .getByRole("button", { name: /workspace\.ts/i })
      .closest("[data-review-file-path]");
    expect(workspace).toBeVisible();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect(scrollIntoView.mock.instances).toContain(workspace);
  });

  it("expands and collapses every folder from one control", async () => {
    const user = userEvent.setup();
    render(
      <ReviewFilesPanel
        files={files}
        search=""
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: /workspace\.ts/i }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Collapse all folders" }),
    ).toBeVisible();

    await user.click(
      screen.getByRole("button", { name: "Collapse all folders" }),
    );
    expect(
      screen.queryByRole("button", { name: /workspace\.ts/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Expand src" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Expand public" })).toBeVisible();

    await user.click(
      screen.getByRole("button", { name: "Expand all folders" }),
    );
    expect(
      screen.getByRole("button", { name: /workspace\.ts/i }),
    ).toBeVisible();
  });

  it("lets a waiting file resume instead of blocking the checkbox", async () => {
    const user = userEvent.setup();
    const onResumeWaiting = vi.fn();
    const waiting = reviewFileEntries(
      [
        {
          id: "held-file",
          path: "src/review/constants.ts",
          previousPath: null,
          changeType: "modified",
          additions: 2,
          deletions: 0,
          isBinary: false,
          skipReason: null,
        },
      ],
      [
        {
          id: "held",
          path: "src/review/constants.ts",
          status: "waiting",
          revisionState: "unchanged",
        },
      ],
    );
    render(
      <ReviewFilesPanel
        files={waiting}
        search=""
        onSelect={vi.fn()}
        onToggle={vi.fn()}
        onResumeWaiting={onResumeWaiting}
      />,
    );

    await user.click(
      screen.getByRole("button", {
        name: "Resume 1 waiting unit in src/review/constants.ts",
      }),
    );
    expect(onResumeWaiting).toHaveBeenCalledWith(
      expect.objectContaining({ id: "held-file" }),
    );

    // Space on a row signs off what is outstanding, so resuming needs its
    // own keyboard stop.
    expect(
      screen.getByRole("button", {
        name: "Resume 1 waiting unit in src/review/constants.ts",
      }).tabIndex,
    ).toBe(0);

    onResumeWaiting.mockClear();
    await user.click(
      screen.getByRole("checkbox", {
        name: /Resume 1 review unit in src\/review\/constants.ts/i,
      }),
    );
    expect(onResumeWaiting).toHaveBeenCalledWith(
      expect.objectContaining({ id: "held-file" }),
    );
  });

  it("resumes a partially reviewed file with Space on its Resume button", async () => {
    const user = userEvent.setup();
    const onResumeWaiting = vi.fn();
    const onToggle = vi.fn();
    const partial = reviewFileEntries(
      [
        {
          id: "partial-file",
          path: "src/review/constants.ts",
          previousPath: null,
          changeType: "modified",
          additions: 2,
          deletions: 0,
          isBinary: false,
          skipReason: null,
        },
      ],
      [
        {
          id: "held",
          path: "src/review/constants.ts",
          status: "waiting",
          revisionState: "unchanged",
        },
        {
          id: "open",
          path: "src/review/constants.ts",
          status: "pending",
          revisionState: "unchanged",
        },
      ],
    );
    render(
      <ReviewFilesPanel
        files={partial}
        search=""
        onSelect={vi.fn()}
        onToggle={onToggle}
        onResumeWaiting={onResumeWaiting}
      />,
    );

    const resume = screen.getByRole("button", {
      name: "Resume 1 waiting unit in src/review/constants.ts",
    });
    expect(resume.tabIndex).toBe(0);
    resume.focus();
    await user.keyboard(" ");
    expect(onResumeWaiting).toHaveBeenCalledWith(
      expect.objectContaining({ id: "partial-file" }),
    );
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("starts with unfinished and zero-unit folders expanded", () => {
    render(
      <ReviewFilesPanel
        files={files}
        search=""
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Collapse src" })).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Collapse public" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Collapse review" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: /workspace\.ts/i }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Collapse all folders" }),
    ).toBeVisible();
  });

  it("collapses fully reviewed branches only on initial load and reveals selections", async () => {
    const user = userEvent.setup();
    const reviewedFiles = reviewFileEntries(files, [
      {
        id: "done",
        path: "src/review/workspace.ts",
        status: "signed_off",
        revisionState: "unchanged",
      },
    ]);
    const props = { search: "", onSelect: noop, onToggle: noop };
    const { rerender } = render(
      <ReviewFilesPanel {...props} files={reviewedFiles} />,
    );
    expect(screen.getByRole("button", { name: "Expand src" })).toBeVisible();
    expect(screen.queryByText("workspace.ts")).not.toBeInTheDocument();
    expect(screen.getByText("duck.png")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Expand src" }));
    expect(screen.getByRole("button", { name: "Expand review" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Expand review" }));
    rerender(<ReviewFilesPanel {...props} files={[...reviewedFiles]} />);
    expect(screen.getByText("workspace.ts")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Collapse src" }));
    rerender(
      <ReviewFilesPanel
        {...props}
        files={reviewedFiles}
        selectedPath="src/review/workspace.ts"
      />,
    );
    expect(screen.getByText("workspace.ts")).toBeVisible();
  });

  it("does not collapse a folder when its last outstanding unit is signed off", () => {
    const props = { search: "", onSelect: noop, onToggle: noop };
    const { rerender } = render(<ReviewFilesPanel {...props} files={files} />);
    rerender(
      <ReviewFilesPanel
        {...props}
        files={reviewFileEntries(
          files,
          files.flatMap((file) =>
            file.units.map((unit) => ({ ...unit, status: "signed_off" })),
          ),
        )}
      />,
    );
    expect(screen.getByText("workspace.ts")).toBeVisible();
  });

  it("reveals a nested search match and restores a manual collapse when the query clears", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ReviewFilesPanel
        files={files}
        search=""
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Collapse review" }));
    expect(
      screen.queryByRole("button", { name: /workspace\.ts/i }),
    ).not.toBeInTheDocument();

    rerender(
      <ReviewFilesPanel
        files={files}
        search="workspace"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: /workspace\.ts/i }),
    ).toBeVisible();

    rerender(
      <ReviewFilesPanel
        files={files}
        search=""
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    expect(
      screen.queryByRole("button", { name: /workspace\.ts/i }),
    ).not.toBeInTheDocument();
  });

  it("collapses a folder the query forced open and forgets it after", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ReviewFilesPanel
        files={files}
        search="workspace"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: /workspace\.ts/i }),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Collapse review" }));

    expect(
      screen.queryByRole("button", { name: /workspace\.ts/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Expand review" })).toBeVisible();

    rerender(
      <ReviewFilesPanel
        files={files}
        search=""
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Expand review" })).toBeVisible();
  });

  it("collapses a query-opened folder with ArrowLeft instead of leaving it", async () => {
    const user = userEvent.setup();
    render(
      <ReviewFilesPanel
        files={files}
        search="workspace"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

    screen.getByRole("button", { name: "Collapse review" }).focus();
    await user.keyboard("{ArrowLeft}");

    expect(
      screen.queryByRole("button", { name: /workspace\.ts/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Expand review" })).toHaveFocus();
  });

  it("keeps its rows mounted when the view around it renders", async () => {
    const user = userEvent.setup();
    let progressReads = 0;
    const countedFiles = files.map((file) => ({
      ...file,
      /** Counts each read a mounted file row makes of its progress. */
      get reviewedUnits() {
        progressReads += 1;
        return 1;
      },
    }));
    /** Stands in for the workspace state that changes above the panel. */
    function Workspace() {
      const [renders, setRenders] = useState(0);
      return (
        <>
          <button type="button" onClick={() => setRenders(renders + 1)}>
            Render {renders}
          </button>
          <ReviewFilesPanel
            files={countedFiles}
            search=""
            selectedPath="src/review/workspace.ts"
            onSelect={noop}
            onToggle={noop}
          />
        </>
      );
    }
    render(<Workspace />);
    expect(progressReads).toBeGreaterThan(0);
    const mounted = progressReads;

    await user.click(screen.getByRole("button", { name: "Render 0" }));

    expect(screen.getByRole("button", { name: "Render 1" })).toBeVisible();
    expect(progressReads).toBe(mounted);
  });

  it("folds files a move left unchanged into one row that opens as a ledger", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const moved = reviewFileEntries(
      [
        {
          id: "academy-layout",
          path: "app/[shell]/academy/layout.tsx",
          previousPath: "app/academy/layout.tsx",
          changeType: "renamed",
          additions: 0,
          deletions: 0,
          isBinary: false,
          skipReason: null,
        },
        {
          id: "bank-page",
          path: "app/[shell]/bank/page.tsx",
          previousPath: "app/vault/index.tsx",
          changeType: "renamed",
          additions: 0,
          deletions: 0,
          isBinary: false,
          skipReason: null,
        },
        {
          id: "admin-page",
          path: "app/[shell]/adminbuilding/page.tsx",
          previousPath: "app/adminbuilding/page.tsx",
          changeType: "renamed",
          additions: 1,
          deletions: 1,
          isBinary: false,
          skipReason: null,
        },
      ],
      [
        {
          id: "admin-import",
          path: "app/[shell]/adminbuilding/page.tsx",
          status: "pending",
          revisionState: "initial",
        },
      ],
    );
    render(
      <ReviewFilesPanel
        files={moved}
        search=""
        onSelect={onSelect}
        onToggle={vi.fn()}
      />,
    );

    const fold = screen.getByRole("button", {
      name: "Expand 2 files moved unchanged from app/",
    });
    expect(fold).toBeVisible();
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("academy")).not.toBeInTheDocument();
    expect(screen.queryByText("bank")).not.toBeInTheDocument();
    expect(screen.getByText("adminbuilding")).toBeVisible();
    expect(
      screen.getByRole("checkbox", {
        name: /Sign off 1 review unit in app\/\[shell\]\/adminbuilding\/page.tsx/i,
      }),
    ).toBeVisible();
    expect(screen.queryByRole("checkbox", { name: /layout.tsx/ })).toBeNull();

    await user.click(fold);

    const ledger = screen.getByRole("list", {
      name: "Files moved unchanged into app/[shell]",
    });
    expect(ledger).toBeVisible();
    const [sameShape, reshaped] = within(ledger).getAllByRole("listitem");
    expect(sameShape).toHaveTextContent(/^academy\/layout\.tsx$/);
    expect(sameShape).toHaveAttribute(
      "title",
      "app/academy/layout.tsx → app/[shell]/academy/layout.tsx",
    );
    expect(reshaped).toHaveTextContent(/^bank\/page\.tsx←vault\/index\.tsx$/);
    expect(fold).toHaveAttribute("aria-expanded", "true");

    fold.focus();
    await user.keyboard("{ArrowLeft}");

    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("list", { name: /moved unchanged into/ }),
    ).toBeNull();

    await user.keyboard(" ");
    expect(fold).toHaveAttribute("aria-expanded", "true");
    await user.keyboard(" ");
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(onSelect).not.toHaveBeenCalled();
  });
});
