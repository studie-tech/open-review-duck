// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  ScanResultList,
  ScanResultNotes,
  useScanResults,
} from "./scan-results";

const query = vi.hoisted(() => ({ data: undefined as unknown }));

vi.mock("~/trpc/react", () => ({
  api: { scan: { results: { useQuery: () => ({ data: query.data }) } } },
}));

const result = {
  id: "0",
  helpUrl: "https://example.com/rule",
  level: "error" as const,
  line: 7,
  message: "Never awaited",
  path: "src/a.ts",
  rule: "no-floating-promises",
  tool: "Linter",
  unitId: "unit-1",
};

/** Stands in for the workspace: the list beside the notes of line 7. */
function Workspace({ openUnit }: { openUnit: (unitId: string) => void }) {
  const { byLine, open, scan } = useScanResults({
    activePath: "src/a.ts",
    activeUnitId: "unit-1",
    openUnit,
    pullRequestId: "pull-request",
  });
  return (
    <>
      <ScanResultNotes results={byLine.get(7)} />
      <ScanResultList onOpen={open} scan={scan} />
    </>
  );
}

afterEach(cleanup);

it("opens a result beside its line", async () => {
  Element.prototype.scrollIntoView = vi.fn();
  query.data = {
    results: [result, { ...result, id: "1", path: "src/b.ts" }],
    tools: ["Linter"],
    total: 2,
  };
  const openUnit = vi.fn();
  render(<Workspace openUnit={openUnit} />);
  const [details, ...others] = screen.getAllByRole("link");
  expect(details).toHaveAttribute("href", "https://example.com/rule");
  expect(others).toEqual([]);
  await userEvent.click(screen.getByRole("button", { name: /a\.ts:7/ }));
  expect(openUnit).toHaveBeenCalledWith("unit-1");
  await waitFor(() =>
    expect(document.activeElement).toHaveAttribute("id", "scan-result-0"),
  );
});

it("lists a few results before the rest", async () => {
  const results = Array.from({ length: 8 }, (_, index) => ({
    ...result,
    id: `${index}`,
  }));
  render(
    <ScanResultList
      onOpen={vi.fn()}
      scan={{ results, tools: ["Linter"], total: 9 }}
    />,
  );
  expect(screen.getAllByRole("listitem")).toHaveLength(5);
  await userEvent.click(screen.getByRole("button", { name: "Show 3 more" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(8);
  expect(screen.getByText("and 1 more")).toBeInTheDocument();
});

it("says when the tools found nothing, and nothing without tools", () => {
  const { container, rerender } = render(
    <ScanResultList
      onOpen={vi.fn()}
      scan={{ results: [], tools: ["CodeQL", "ESLint"], total: 0 }}
    />,
  );
  expect(
    screen.getByText("Nothing from CodeQL or ESLint in the changed code."),
  ).toBeInTheDocument();
  rerender(
    <ScanResultList
      onOpen={vi.fn()}
      scan={{ results: [], tools: [], total: 0 }}
    />,
  );
  expect(container).toBeEmptyDOMElement();
});
