// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReviewCheckSettings } from "./review-check-settings";

const state = vi.hoisted(() => ({
  administrator: true,
  checks: [] as { id: string; name: string; instructions: string }[],
  error: null as Error | null,
  refetch: vi.fn(),
  remove: vi.fn(),
  save: vi.fn(),
  saving: false,
}));

vi.mock("~/components/workspace-access", () => ({
  useWorkspaceAdministrator: () => state.administrator,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({ check: { list: { invalidate: vi.fn() } } }),
    check: {
      list: {
        useQuery: () => ({
          data: state.error ? undefined : state.checks,
          error: state.error,
          refetch: state.refetch,
        }),
      },
      remove: {
        useMutation: () => ({ isPending: false, mutate: state.remove }),
      },
      save: {
        useMutation: (options: { onSuccess: () => void }) => ({
          isPending: state.saving,
          mutate: (input: unknown) => {
            state.save(input);
            options.onSuccess();
          },
        }),
      },
    },
  },
}));

const changelog = {
  id: "check-1",
  name: "Changelog",
  instructions: "Has an entry",
};

beforeEach(() => {
  state.administrator = true;
  state.checks = [changelog];
  state.error = null;
  state.saving = false;
  state.remove.mockReset();
  state.save.mockReset();
});
afterEach(cleanup);

it("adds a check and closes the form", async () => {
  state.checks = [];
  render(<ReviewCheckSettings repositoryId="repository-1" />);
  await userEvent.click(screen.getByRole("button", { name: "Add check" }));
  const name = screen.getByRole("textbox", { name: "Name" });
  expect(name).toHaveFocus();
  await userEvent.type(name, "Tests");
  await userEvent.type(
    screen.getByRole("textbox", { name: "What a pull request has to meet" }),
    "New behavior has a test",
  );
  await userEvent.click(screen.getByRole("button", { name: "Add check" }));
  expect(state.save).toHaveBeenCalledWith({
    repositoryId: "repository-1",
    name: "Tests",
    instructions: "New behavior has a test",
  });
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("edits and removes a check", async () => {
  render(<ReviewCheckSettings repositoryId="repository-1" />);
  await userEvent.click(screen.getByRole("button", { name: "Edit Changelog" }));
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "s");
  await userEvent.click(screen.getByRole("button", { name: "Save check" }));
  expect(state.save).toHaveBeenCalledWith({
    repositoryId: "repository-1",
    id: "check-1",
    name: "Changelogs",
    instructions: "Has an entry",
  });
  await userEvent.click(
    screen.getByRole("button", { name: "Remove Changelog" }),
  );
  expect(state.remove).toHaveBeenCalledWith({ id: "check-1" });
});

it("only shows members what the checks are", () => {
  state.administrator = false;
  render(<ReviewCheckSettings repositoryId="repository-1" />);
  expect(screen.getByText("Has an entry")).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
});

it("keeps the open form in place while it is saved", async () => {
  state.checks = [changelog, { ...changelog, id: "check-2", name: "Tests" }];
  const { rerender } = render(
    <ReviewCheckSettings repositoryId="repository-1" />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Edit Changelog" }));
  state.saving = true;
  rerender(<ReviewCheckSettings repositoryId="repository-1" />);
  expect(screen.getByRole("textbox", { name: "Name" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Edit Tests" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Add check" })).toBeDisabled();
});

it("says when the checks could not be loaded", async () => {
  state.error = new Error("Offline");
  render(<ReviewCheckSettings repositoryId="repository-1" />);
  expect(screen.getByRole("alert")).toHaveTextContent("could not be loaded");
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(state.refetch).toHaveBeenCalledOnce();
});
