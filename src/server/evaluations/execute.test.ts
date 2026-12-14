import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const values = vi.fn();
  return {
    values,
    insert: vi.fn(() => ({
      values: (row: unknown) => {
        values(row);
        return { onConflictDoNothing: async () => undefined };
      },
    })),
    findRun: vi.fn(),
    findDataset: vi.fn(),
    findResult: vi.fn(),
    resolveAiModel: vi.fn(),
    evaluateCase: vi.fn(),
    sealEval: vi.fn(),
  };
});
vi.mock("~/server/db", () => ({
  db: {
    query: {
      evalRuns: { findFirst: mocks.findRun },
      evalDatasets: { findFirst: mocks.findDataset },
      evalResults: { findFirst: mocks.findResult },
    },
    insert: mocks.insert,
  },
}));
vi.mock("~/server/ai/models", () => ({
  AiModelConfigurationError: class AiModelConfigurationError extends Error {},
  resolveAiModel: mocks.resolveAiModel,
}));
vi.mock("./runner", () => ({ evaluateCase: mocks.evaluateCase }));
vi.mock("./store", () => ({
  openEval: async () => ({
    provider: "local",
    model: "model",
    cases: [{ id: "case" }],
  }),
  sealEval: mocks.sealEval,
}));

import { AiModelConfigurationError } from "~/server/ai/models";
import { executeEvaluationCase } from "./execute";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findRun.mockResolvedValue({
    status: "running",
    datasetId: "dataset",
    encryptedSnapshot: "sealed",
  });
  mocks.findDataset.mockResolvedValue({ workspaceId: "workspace" });
  mocks.findResult.mockResolvedValue(undefined);
  mocks.sealEval.mockImplementation(async (_w, _id, value) => value);
});

it("records a deliberate model configuration error as the case result", async () => {
  mocks.resolveAiModel.mockRejectedValueOnce(
    new AiModelConfigurationError("Local AI provider is not configured"),
  );
  await executeEvaluationCase("run", "case");
  expect(mocks.values).toHaveBeenCalledWith(
    expect.objectContaining({
      caseId: "case",
      encryptedOutput: expect.objectContaining({
        prediction: "error",
        failure: { category: "configuration" },
      }),
    }),
  );
  expect(mocks.evaluateCase).not.toHaveBeenCalled();
});

it("rethrows transient model resolution errors so the step retries", async () => {
  const outage = new Error("connection terminated");
  mocks.resolveAiModel.mockRejectedValueOnce(outage);
  await expect(executeEvaluationCase("run", "case")).rejects.toBe(outage);
  expect(mocks.values).not.toHaveBeenCalled();
});
