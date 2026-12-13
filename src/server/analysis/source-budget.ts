import "server-only";
import type { SourceFile } from "./types";

/** Selects complete source files without exceeding the configured byte budget. */
export function applySourceBudget(files: SourceFile[], maximumBytes: number) {
  let usedBytes = 0;
  return files.map((file) => {
    if (file.skipReason) return file;
    const fileBytes =
      Buffer.byteLength(file.content) +
      Buffer.byteLength(file.previousContent ?? "");
    if (usedBytes + fileBytes > maximumBytes) {
      return {
        ...file,
        content: "",
        previousContent: undefined,
        skipReason: "too_large" as const,
      };
    }
    usedBytes += fileBytes;
    return file;
  });
}
