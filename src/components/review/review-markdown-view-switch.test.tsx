// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewMarkdownViewSwitch } from "./review-markdown-view-switch";

afterEach(cleanup);

describe("ReviewMarkdownViewSwitch", () => {
  it("names both presentations and reports the selected one", async () => {
    const onChange = vi.fn();
    render(<ReviewMarkdownViewSwitch view="preview" onChange={onChange} />);

    expect(
      screen.getByRole("button", { name: "Preview view" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Raw view" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    await userEvent.click(screen.getByRole("button", { name: "Raw view" }));
    expect(onChange).toHaveBeenCalledWith("raw");
  });
});
