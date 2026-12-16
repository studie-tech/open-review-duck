import { describe, expect, it } from "vitest";
import { unitStorageVerificationRequest } from "./unit-storage-verification";

const id = "0b6f0f8e-3c55-4a41-9f6e-2f8d7c1e5a10";
const other = "7d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

/** Reads a request's verification for a query string. */
function request(query: string) {
  return unitStorageVerificationRequest(new URLSearchParams(query), 99);
}

describe("unit storage verification requests", () => {
  it("samples a few snapshots when the request names none", () => {
    expect(request("")).toEqual({ sample: 2, deadline: 99 });
  });

  it("reads every snapshot, a sample, or named snapshots", () => {
    expect(request(`verifyUnitStorage=all&verifyAfter=${id}`)).toEqual({
      sample: "all",
      after: id,
      deadline: 99,
    });
    expect(request("verifyUnitStorage=25")).toEqual({
      sample: 25,
      deadline: 99,
    });
    expect(request(`verifyUnitStorage=${id},${other}`)).toEqual({
      snapshotIds: [id, other],
      deadline: 99,
    });
  });

  it("refuses what it cannot read", () => {
    expect(() => request("verifyUnitStorage=0")).toThrow();
    expect(() => request("verifyUnitStorage=some")).toThrow();
    expect(() => request(`verifyUnitStorage=${id},x`)).toThrow();
    expect(() => request("verifyUnitStorage=all&verifyAfter=x")).toThrow();
  });
});
