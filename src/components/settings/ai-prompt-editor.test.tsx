// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AI_PROMPT_CATALOG, AI_PROMPT_KEYS } from "~/config/ai-prompt-catalog";
import { AiPromptEditor } from "./ai-prompt-editor";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  restore: vi.fn(),
  stored: {} as Record<string, string>,
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      ai: { prompts: { invalidate: vi.fn() } },
    }),
    ai: {
      prompts: {
        useQuery: () => ({
          data: AI_PROMPT_KEYS.map((key) => {
            const body = mocks.stored[key] ?? `body:${key}`;
            return {
              ...AI_PROMPT_CATALOG[key],
              body,
              defaultBody: `body:${key}`,
              modified: body !== `body:${key}`,
            };
          }),
          isPending: false,
          error: null,
        }),
      },
      savePrompt: {
        useMutation: (options: {
          onSuccess: (
            result: { ok: true; body: string },
            input: { key: string; body: string },
          ) => Promise<void>;
        }) => ({
          mutate: (input: { key: string; body: string }) => {
            mocks.save(input);
            // The server trims the body before storing it.
            mocks.stored[input.key] = input.body.trim();
            void options.onSuccess(
              { ok: true, body: input.body.trim() },
              input,
            );
          },
          isPending: false,
        }),
      },
      restorePrompt: {
        useMutation: () => ({
          mutate: mocks.restore,
          isPending: false,
        }),
      },
    },
  },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.stored = {};
});

describe("AiPromptEditor", () => {
  it("opens on the explanation pipeline and keeps save disabled until it changes", () => {
    render(<AiPromptEditor />);

    expect(
      screen.getByRole("heading", { name: "Model prompts" }),
    ).toBeVisible();
    expect(screen.getByRole("tab", { name: "Explanations" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      screen.getByRole("button", { current: "step" }),
    ).toHaveAccessibleName(/System/);
    expect(
      screen.getByRole("heading", { name: "Explanation system" }),
    ).toBeVisible();
    expect(screen.getByRole("textbox")).toHaveValue("body:explain.system");
    expect(screen.getByRole("button", { name: "Save prompt" })).toBeDisabled();
  });

  it("walks the explanation flow and the shared deep-review pipeline", async () => {
    const user = userEvent.setup();
    render(<AiPromptEditor />);

    await user.click(screen.getByRole("button", { name: "Step 3: Task" }));
    expect(screen.getByRole("textbox")).toHaveValue("body:explain.unit_task");
    expect(
      screen.getByRole("heading", { name: "Explain a unit" }),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: /Answer a question/ }));
    expect(screen.getByRole("textbox")).toHaveValue(
      "body:explain.question_task",
    );

    await user.click(screen.getByRole("tab", { name: "Deep review" }));
    expect(
      screen.getByText(/same pipeline reviews a pull request/i),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { current: "step" }),
    ).toHaveAccessibleName(/Plan/);
    expect(
      screen.getAllByText("Shared by pull requests and snapshots").length,
    ).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: "Step 2: Scout" }));
    expect(
      screen.getByRole("button", { name: /System · repository/ }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: /Final turn/ })).toBeVisible();

    await user.click(
      screen.getByRole("button", { name: "Step 3: Change type" }),
    );
    expect(screen.getByRole("button", { name: /PR deleted/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /Repo current/ })).toBeVisible();
    expect(screen.queryByText("Repository review")).not.toBeInTheDocument();
  });

  it("leaves a saved prompt clean when the server trims its whitespace", async () => {
    const user = userEvent.setup();
    const onDirtyChange = vi.fn();
    render(<AiPromptEditor onDirtyChange={onDirtyChange} />);

    const editor = screen.getByRole("textbox");
    await user.type(editor, " edited  {enter}{enter}");
    expect(screen.getByText("Unsaved changes")).toBeVisible();
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await user.click(screen.getByRole("button", { name: "Save prompt" }));

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save prompt" }),
      ).toBeDisabled(),
    );
    expect(editor).toHaveValue("body:explain.system edited");
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it("discards an unsaved draft back to the stored prompt", async () => {
    const user = userEvent.setup();
    render(<AiPromptEditor />);

    await user.type(screen.getByRole("textbox"), " draft");
    await user.click(screen.getByRole("button", { name: "Discard changes" }));

    expect(screen.getByRole("textbox")).toHaveValue("body:explain.system");
    expect(
      screen.queryByRole("button", { name: "Discard changes" }),
    ).not.toBeInTheDocument();
  });

  it("asks before replacing a custom prompt with the default", async () => {
    const user = userEvent.setup();
    mocks.stored["explain.system"] = "custom system prompt";
    render(<AiPromptEditor />);

    await user.click(screen.getByRole("button", { name: "Restore default" }));
    expect(mocks.restore).not.toHaveBeenCalled();
    expect(
      screen.getByRole("heading", { name: "Restore the shipped default?" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.restore).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Restore default" }));
    await user.click(
      screen.getByRole("button", { name: /Restore default.*Enter/ }),
    );
    expect(mocks.restore).toHaveBeenCalledWith({ key: "explain.system" });
  });

  it("moves between pipelines with arrow keys and labels the panel", async () => {
    const user = userEvent.setup();
    render(<AiPromptEditor />);

    const explanations = screen.getByRole("tab", { name: "Explanations" });
    expect(explanations).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("tab", { name: "Grouping" })).toHaveAttribute(
      "tabindex",
      "-1",
    );
    expect(screen.getByRole("tabpanel", { name: "Explanations" })).toBe(
      document.getElementById(explanations.getAttribute("aria-controls") ?? ""),
    );

    explanations.focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Deep review" })).toHaveFocus();
    expect(screen.getByRole("tab", { name: "Deep review" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(screen.getByRole("tab", { name: "Grouping" })).toHaveFocus();
  });

  it("announces edited pipeline steps", () => {
    mocks.stored["explain.submit"] = "custom submit";
    render(<AiPromptEditor />);

    expect(
      screen.getByRole("button", { name: "Step 4: Submit, edited" }),
    ).toBeVisible();
  });
});
