import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: {
      "server-only": fileURLToPath(
        new URL("./src/test/server-only.ts", import.meta.url),
      ),
    },
  },
  test: {
    environment: "node",
    // Every worker shares the machine, so a cold grammar compile or a
    // repository-sized input that takes two seconds alone can take several
    // times that while the rest of the suite runs beside it.
    testTimeout: 30_000,
    setupFiles: [
      "./src/test/setup-environment.ts",
      "./src/test/force-unit-database.ts",
      "./src/test/setup-tree-sitter.ts",
    ],
    exclude: [
      ...configDefaults.exclude,
      "**/.claude/**",
      "**/.codex/**",
      "**/.cursor/**",
      "**/*.integration.test.ts",
      "tests/e2e/**",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: [
        "src/lib/**/*.ts",
        "src/server/analysis/**/*.ts",
        "src/server/ai/**/*.ts",
        "src/server/api/routers/**/*.ts",
        "src/server/providers/**/*.ts",
        "src/server/security/**/*.ts",
        "src/server/sync/**/*.ts",
        "src/server/workspaces/**/*.ts",
        "src/validators/**/*.ts",
      ],
      exclude: ["**/*.test.ts", "**/types.ts", "**/*.d.ts"],
      thresholds: {
        branches: 20,
        functions: 25,
        lines: 30,
        statements: 30,
      },
    },
  },
});
