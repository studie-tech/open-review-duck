// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { Toaster } from "sonner";
import { afterEach, describe, expect, it } from "vitest";
import { ReaderToaster, readerToast } from "./reader-toast";

afterEach(cleanup);

describe("readerToast", () => {
  it("shows reader notifications only in the reader's toaster", async () => {
    render(
      <>
        <Toaster />
        <ReaderToaster />
      </>,
    );

    act(() => {
      readerToast.success("File reviewed");
    });

    const toast = await screen.findByText("File reviewed");
    expect(toast.closest("[data-sonner-toaster]")).toHaveStyle({
      "--offset-bottom": "88px",
    });
    expect(screen.getAllByText("File reviewed")).toHaveLength(1);
  });
});
