import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: ["src/index.ts", "src/postinstall.ts", "src/context.ts", "src/types.ts"],
      thresholds: {
        statements: 90,
        branches: 84,
        functions: 92,
        lines: 90,
      },
    },
  },
});
