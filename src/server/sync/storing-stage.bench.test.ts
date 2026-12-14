import { appendFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { clusterReviewConcepts } from "~/server/analysis/concepts";
import { calculateRevisionDepths } from "~/server/analysis/engine";
import type { AnalyzedUnit, SourceFile } from "~/server/analysis/types";
import { repositoryAnalysis } from "~/server/repo-reviews/repository-analysis";
import { prepareSnapshotAnalysis } from "./persist-snapshot-analysis";

/**
 * Measures the storing stage's pure computation on a repository shaped like a
 * large mixed-language monorepo: time, the longest event-loop block and peak
 * memory of each step. It only runs when asked for:
 *
 *   STORING_BENCH_FILES=6000 STORING_BENCH_REPORT=/tmp/storing.txt \
 *     pnpm vitest run src/server/sync/storing-stage.bench.test.ts
 *
 * 6,000 files of this shape hold about 50,000 review units. The tree mixes
 * TypeScript packages whose modules form import chains and one package-wide
 * import cycle, a C# project whose classes reference each other in one large
 * cycle, shared hub modules every other file imports, and many small JSON and
 * YAML documents. A second capture changes one file in twenty, so most units
 * carry no changed lines.
 */
const FILES = Number(process.env.STORING_BENCH_FILES ?? 0);

/** A small deterministic pseudo-random sequence. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Lines that resemble application code inside a function body. */
function body(index: number, revision: number, lines: number) {
  const result: string[] = [];
  for (let line = 0; line < lines; line += 1) {
    result.push(
      line % 2 === 0
        ? `  const value${line} = input.filter((item) => item.weight > ${line + (index % 7)}).length + ${revision};`
        : `  if (value${line - 1} > ${line * 3}) total += value${line - 1} * ${index % 11};`,
    );
  }
  return result;
}

/** Builds a synthetic repository revision; `revision` changes one file in twenty. */
function repositoryTree(fileCount: number, revision: number) {
  const next = random(7);
  const files = new Map<string, string>();
  const typescriptCount = Math.floor(fileCount * 0.55);
  const csharpCount = Math.floor(fileCount * 0.3);
  const jsonCount = Math.floor(fileCount * 0.1);
  const yamlCount = fileCount - typescriptCount - csharpCount - jsonCount;
  /** The revision a file carries: the capture's, for one file in twenty. */
  const changed = (index: number) =>
    revision > 0 && index % 20 === 0 ? revision : 0;

  files.set(
    "src/core/hub.ts",
    [
      "export function log(message: string) {",
      "  return console.log(message);",
      "}",
      "",
      "export function assertValid(value: unknown) {",
      "  if (!value) throw new Error('invalid');",
      "  return value;",
      "}",
      "",
      "export interface Entity {",
      "  readonly id: string;",
      "}",
      "",
    ].join("\n"),
  );
  // The first package's modules import one another in a ring with chords,
  // the way a package's files reach each other through a barrel file.
  const packageSize = 150;
  const cyclicModules = Math.min(1_500, Math.floor(typescriptCount / 2));
  for (let index = 0; index < typescriptCount; index += 1) {
    const cyclic = index < cyclicModules;
    const packageIndex = cyclic ? 0 : 1 + Math.floor(index / packageSize);
    const path = `src/packages/p${packageIndex}/module${index}.ts`;
    const imports = [
      'import { log, assertValid, type Entity } from "../../core/hub";',
    ];
    const calls: string[] = [];
    /** Imports and calls the first helper of another module. */
    const neighbor = (target: number) => {
      const targetPackage =
        target < cyclicModules ? 0 : 1 + Math.floor(target / packageSize);
      imports.push(
        `import { helper${target}A } from "../p${targetPackage}/module${target}";`,
      );
      calls.push(`  total += helper${target}A(total);`);
    };
    if (cyclic) {
      neighbor((index + 1) % cyclicModules);
      if (next() < 0.3)
        neighbor(Math.floor(next() * cyclicModules) % cyclicModules);
    } else if (index % packageSize !== 0) {
      neighbor(index - 1);
    }
    const lines = [
      ...imports,
      "",
      `export interface Module${index}Options extends Entity {`,
      "  readonly label: string;",
      "}",
      "",
      `export class Module${index}Service {`,
      `  constructor(private readonly options: Module${index}Options) {}`,
      "",
      "  compute(input: { weight: number }[]) {",
      "    let total = 0;",
      ...body(index, changed(index), 6).map((line) => `  ${line}`),
      "    log(String(total));",
      "    return total;",
      "  }",
      "",
      "  remember(value: number) {",
      "    return assertValid(value);",
      "  }",
      "}",
      "",
    ];
    for (const suffix of ["A", "B", "C"]) {
      lines.push(
        `export function helper${index}${suffix}(input: number) {`,
        "  let total = input;",
        ...body(index + suffix.charCodeAt(0), 0, 4).map((line) =>
          line.replace("input.filter", "[{ weight: input }].filter"),
        ),
        ...(suffix === "A" ? calls : []),
        "  return total;",
        "}",
        "",
      );
    }
    files.set(path, lines.join("\n"));
  }
  // C# classes reference one another by name: each class uses the next and a
  // random other class, so the project forms one strongly connected tangle.
  for (let index = 0; index < csharpCount; index += 1) {
    const path = `dotnet/Project/Area${index % 40}/Service${index}.cs`;
    const following = `Service${(index + 1) % csharpCount}`;
    const other = `Service${Math.floor(next() * csharpCount)}`;
    const methods: string[] = [];
    for (let method = 0; method < 6; method += 1) {
      methods.push(
        `        public int Handle${index}x${method}(int input)`,
        "        {",
        "            var total = input;",
        `            total += ${method + changed(index)};`,
        method === 0
          ? `            total += new ${following}().Handle${(index + 1) % csharpCount}x1(total);`
          : method === 1
            ? `            total += ${other}.Shared(total);`
            : `            Logger.Write("handled ${index}.${method}");`,
        "            return total;",
        "        }",
        "",
      );
    }
    files.set(
      path,
      [
        "using System;",
        "",
        "namespace Project.Services",
        "{",
        `    public class Service${index}`,
        "    {",
        "        public static int Shared(int value)",
        "        {",
        `            return value + ${index};`,
        "        }",
        "",
        ...methods,
        "    }",
        "}",
        "",
      ].join("\n"),
    );
  }
  files.set(
    "dotnet/Project/Logger.cs",
    [
      "namespace Project.Services",
      "{",
      "    public static class Logger",
      "    {",
      "        public static void Write(string message)",
      "        {",
      "            Console.WriteLine(message);",
      "        }",
      "    }",
      "}",
      "",
    ].join("\n"),
  );
  for (let index = 0; index < jsonCount; index += 1) {
    files.set(
      `config/settings${index}.json`,
      `${JSON.stringify(
        {
          name: `settings-${index}`,
          enabled: index % 2 === 0,
          retries: 3 + changed(index),
          endpoints: { primary: `https://example.test/${index}` },
        },
        null,
        2,
      )}\n`,
    );
  }
  for (let index = 0; index < yamlCount; index += 1) {
    files.set(
      `deploy/service${index}.yaml`,
      [
        `name: service-${index}`,
        `replicas: ${2 + changed(index)}`,
        "resources:",
        "  cpu: 250m",
        "  memory: 256Mi",
        "",
      ].join("\n"),
    );
  }
  return files;
}

/** Converts the trees of two captures into the source files a sync analyzes. */
function sourceFiles(
  current: Map<string, string>,
  previous?: Map<string, string>,
): SourceFile[] {
  return [...current.keys()].sort().map((path) => {
    const content = current.get(path) ?? "";
    const previousContent = previous?.get(path);
    return previousContent === undefined
      ? { path, content, changeType: "added", reviewWholeFile: true }
      : {
          path,
          content,
          previousContent,
          changeType: "modified",
          reviewWholeFile: true,
        };
  });
}

/** Converts bytes to whole mebibytes. */
const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

/** Measures one step's wall time, longest event-loop block and peak memory. */
async function measured<Result>(
  label: string,
  run: () => Result | Promise<Result>,
) {
  let peakRss = process.memoryUsage().rss;
  let peakHeap = process.memoryUsage().heapUsed;
  let longestBlock = 0;
  let lastTick = performance.now();
  const sampler = setInterval(() => {
    const now = performance.now();
    longestBlock = Math.max(longestBlock, now - lastTick - 10);
    lastTick = now;
    const memory = process.memoryUsage();
    peakRss = Math.max(peakRss, memory.rss);
    peakHeap = Math.max(peakHeap, memory.heapUsed);
  }, 10);
  const started = performance.now();
  const cpuStarted = process.cpuUsage();
  try {
    const result = await run();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const ended = performance.now() - 20;
    longestBlock = Math.max(longestBlock, ended - lastTick - 10);
    const cpu = process.cpuUsage(cpuStarted);
    const memory = process.memoryUsage();
    peakRss = Math.max(peakRss, memory.rss);
    peakHeap = Math.max(peakHeap, memory.heapUsed);
    appendFileSync(
      process.env.STORING_BENCH_REPORT ?? "/dev/stderr",
      `${label.padEnd(36)} wall=${String(Math.round(ended - started)).padStart(7)}ms cpu=${String(Math.round((cpu.user + cpu.system) / 1000)).padStart(7)}ms maxBlock=${String(Math.round(Math.max(0, longestBlock))).padStart(6)}ms peakRss=${mb(peakRss)}MB peakHeap=${mb(peakHeap)}MB\n`,
    );
    return result;
  } finally {
    clearInterval(sampler);
  }
}

/** Reports the size of the largest strongly connected dependency component. */
function largestCycle(units: readonly AnalyzedUnit[]) {
  const dependencies = new Map(
    units.map((unit) => [unit.stableKey, unit.dependencies]),
  );
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  let counter = 0;
  let largest = 0;
  for (const root of dependencies.keys()) {
    if (index.has(root)) continue;
    const frames: { key: string; next: number }[] = [{ key: root, next: 0 }];
    index.set(root, counter);
    low.set(root, counter);
    counter += 1;
    stack.push(root);
    onStack.add(root);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1] as { key: string; next: number };
      const children = dependencies.get(frame.key) ?? [];
      if (frame.next < children.length) {
        const child = children[frame.next] as string;
        frame.next += 1;
        if (!dependencies.has(child)) continue;
        if (!index.has(child)) {
          index.set(child, counter);
          low.set(child, counter);
          counter += 1;
          stack.push(child);
          onStack.add(child);
          frames.push({ key: child, next: 0 });
        } else if (onStack.has(child)) {
          low.set(
            frame.key,
            Math.min(low.get(frame.key) ?? 0, index.get(child) ?? 0),
          );
        }
        continue;
      }
      frames.pop();
      const parent = frames[frames.length - 1];
      if (parent) {
        low.set(
          parent.key,
          Math.min(low.get(parent.key) ?? 0, low.get(frame.key) ?? 0),
        );
      }
      if (low.get(frame.key) === index.get(frame.key)) {
        let size = 0;
        while (true) {
          const member = stack.pop() as string;
          onStack.delete(member);
          size += 1;
          if (member === frame.key) break;
        }
        largest = Math.max(largest, size);
      }
    }
  }
  return largest;
}

/** Runs the storing stage's pure computation over one capture. */
async function measuredCapture(label: string, files: SourceFile[]) {
  const analysis = await measured(`${label} analysis`, () =>
    repositoryAnalysis(files),
  );
  const units = analysis.units;
  const reviewable = units.filter(({ kind }) => kind !== "file");
  appendFileSync(
    process.env.STORING_BENCH_REPORT ?? "/dev/stderr",
    `${label} files=${files.length} units=${units.length} reviewable=${reviewable.length} dependencies=${units.reduce((total, unit) => total + unit.dependencies.length, 0)} unchanged=${reviewable.filter((unit) => unit.changedLineCount === 0).length} largestCycle=${largestCycle(units)}\n`,
  );
  await measured(`${label} revision depths`, () =>
    calculateRevisionDepths(
      new Map(units.map((unit) => [unit.stableKey, unit.dependencies])),
    ),
  );
  await measured(`${label} concept clustering`, () =>
    clusterReviewConcepts(reviewable),
  );
  const storedFileByPath = new Map(files.map((file) => [file.path, { file }]));
  const prepared = await measured(`${label} prepareSnapshotAnalysis`, () =>
    prepareSnapshotAnalysis(units, files, storedFileByPath),
  );
  return prepared;
}

describe.skipIf(FILES === 0)("storing stage at repository scale", () => {
  it("prepares a first capture and an update of a large mixed repository", async () => {
    appendFileSync(
      process.env.STORING_BENCH_REPORT ?? "/dev/stderr",
      `baseline rss=${mb(process.memoryUsage().rss)}MB heap=${mb(process.memoryUsage().heapUsed)}MB\n`,
    );
    const first = repositoryTree(FILES, 0);
    const initial = await measuredCapture("initial", sourceFiles(first));
    expect(initial.conceptDefinitions.length).toBeGreaterThan(0);
    const second = repositoryTree(FILES, 1);
    const update = await measuredCapture("update", sourceFiles(second, first));
    expect(update.conceptDefinitions.length).toBeGreaterThan(0);
  }, 3_600_000);
});
