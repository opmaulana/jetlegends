import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    include: ["tools/perf-sim/**/*.sim.ts"],
    testTimeout: 300_000,
    // One process, sequential: the probes time themselves.
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
    fileParallelism: false
  }
});
