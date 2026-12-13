// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewMode } from "~/lib/review-files";
import { ReviewModeSwitch } from "./review-mode-switch";

afterEach(cleanup);

/** Keeps the switch controlled the way the workspace does. */
function ControlledSwitch({ onChange }: { onChange: (mode: string) => void }) {
  const [mode, setMode] = useState<ReviewMode>("files");
  return (
    <>
      <button type="button">Before</button>
      <ReviewModeSwitch
        mode={mode}
        onChange={(next) => {
          setMode(next);
          onChange(next);
        }}
      />
      <button type="button">After</button>
    </>
  );
}

describe("ReviewModeSwitch", () => {
  it("presents Files first, then Guided, and changes without mutation", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<ReviewModeSwitch mode="files" onChange={onChange} />);

    expect(screen.getByRole("group", { name: "Review view" })).toHaveClass(
      "w-full",
    );
    expect(
      screen
        .getAllByRole("radio")
        .map((radio) => radio.closest("label")?.textContent),
    ).toEqual(["Files", "Guided"]);
    expect(screen.getByRole("radio", { name: "Files" })).toBeChecked();
    await user.click(screen.getByText("Guided"));
    expect(onChange).toHaveBeenCalledWith("path");
  });

  it("is one Tab stop whose arrow keys move the selection", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<ControlledSwitch onChange={onChange} />);

    screen.getByRole("button", { name: "Before" }).focus();
    await user.tab();
    const files = screen.getByRole("radio", { name: "Files" });
    expect(files).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "After" })).toHaveFocus();

    files.focus();
    await user.keyboard("{ArrowRight}");
    expect(onChange).toHaveBeenLastCalledWith("path");
    expect(screen.getByRole("radio", { name: "Guided" })).toBeChecked();
  });

  it("leaves focus in place when chosen with a pointer", async () => {
    const user = userEvent.setup();
    render(<ControlledSwitch onChange={vi.fn()} />);
    const before = screen.getByRole("button", { name: "Before" });
    before.focus();
    const mouseDown = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    });
    screen.getByText("Guided").dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);
    await user.click(screen.getByText("Guided"));
    expect(screen.getByRole("radio", { name: "Guided" })).toBeChecked();
  });
});
