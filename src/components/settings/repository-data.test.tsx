// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImportedRepository } from "./provider-common";
import { RepositoryData, repositoryExportFileName } from "./repository-data";

const { exportFetch, retentionMutate } = vi.hoisted(() => ({
  exportFetch: vi.fn(),
  retentionMutate: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      provider: { exportRepositoryData: { fetch: exportFetch } },
    }),
    provider: {
      updateRepositoryRetention: {
        useMutation: () => ({ isPending: false, mutate: retentionMutate }),
      },
    },
  },
}));

const repository = {
  id: "repository-1",
  owner: "Acme Inc",
  name: "web/app",
  sourceRetentionDays: 30,
  sourceRetentionSnapshots: 5,
} as ImportedRepository;

afterEach(() => {
  cleanup();
  exportFetch.mockReset();
  retentionMutate.mockReset();
});

describe("repositoryExportFileName", () => {
  it("builds a safe, dated file name", () => {
    expect(
      repositoryExportFileName(repository, new Date("2026-12-13T10:00:00Z")),
    ).toBe("reviewduck-acme-inc-web-app-2026-12-13.json");
  });
});

describe("RepositoryData", () => {
  /** Renders the section for the sample repository. */
  function renderSection() {
    const onRetentionSaved = vi.fn();
    render(
      <RepositoryData
        limits={{ days: 30, snapshots: 5 }}
        onRetentionSaved={onRetentionSaved}
        repository={repository}
      />,
    );
    return { onRetentionSaved };
  }

  it("saves a shorter retention window", async () => {
    renderSection();
    const save = screen.getByRole("button", { name: "Save retention" });
    expect(save).toBeDisabled();

    const days = screen.getByLabelText(/Keep for/);
    await userEvent.clear(days);
    await userEvent.type(days, "7");
    await userEvent.click(save);

    expect(retentionMutate).toHaveBeenCalledWith({
      repositoryId: "repository-1",
      days: 7,
      snapshots: 5,
    });
  });

  it("refuses values above the deployment limit", async () => {
    renderSection();
    const snapshots = screen.getByLabelText(/Keep at most/);
    await userEvent.clear(snapshots);
    await userEvent.type(snapshots, "50");

    expect(snapshots).toHaveAttribute("aria-invalid", "true");
    expect(
      screen.getByRole("button", { name: "Save retention" }),
    ).toBeDisabled();
  });

  it("downloads the repository export as JSON", async () => {
    exportFetch.mockResolvedValue({ repository: { id: "repository-1" } });
    const createObjectURL = vi.fn(() => "blob:export");
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    renderSection();

    await userEvent.click(screen.getByRole("button", { name: "Export JSON" }));

    expect(exportFetch).toHaveBeenCalledWith(
      { repositoryId: "repository-1" },
      { staleTime: 0 },
    );
    expect(click).toHaveBeenCalled();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:export");
    click.mockRestore();
  });
});
