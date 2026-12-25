// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ReviewCheckResults } from "./review-check-results";

const accept = vi.hoisted(() => vi.fn());

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({}),
    check: {
      accept: { useMutation: () => ({ isPending: false, mutate: accept }) },
    },
  },
}));

afterEach(cleanup);

it("offers to accept what did not pass, and to take that back", async () => {
  const result = { explanation: "", accepted: false, acceptedBy: null };
  render(
    <ReviewCheckResults
      results={[
        { ...result, id: "1", name: "Tests", outcome: "passed" },
        {
          ...result,
          id: "2",
          name: "Changelog",
          outcome: "failed",
          explanation: "No entry.",
        },
        {
          ...result,
          id: "3",
          name: "Docs",
          outcome: "inconclusive",
          accepted: true,
          acceptedBy: "Robin",
        },
      ]}
    />,
  );
  const [passed, failed, accepted] = screen.getAllByRole("listitem");
  if (!passed || !failed || !accepted) throw new Error("Results missing");
  expect(within(passed).queryByRole("button")).toBeNull();
  expect(within(failed).getByText("No entry.")).toBeInTheDocument();
  await userEvent.click(
    within(failed).getByRole("button", { name: "Accept Changelog anyway" }),
  );
  expect(accept).toHaveBeenLastCalledWith({ accepted: true, resultId: "2" });
  expect(within(accepted).getByText("Accepted by Robin")).toBeInTheDocument();
  await userEvent.click(within(accepted).getByRole("button"));
  expect(accept).toHaveBeenLastCalledWith({ accepted: false, resultId: "3" });
});

it("takes no room without checks", () => {
  const { container } = render(<ReviewCheckResults results={[]} />);
  expect(container).toBeEmptyDOMElement();
});
