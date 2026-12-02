import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["*.test.ts"],
    // One forked network shared by every step, so the steps run in order in one process.
    pool: "forks",
    fileParallelism: false,
    testTimeout: 30 * 60_000,
    hookTimeout: 30 * 60_000,
    bail: 1,
    // Chopsticks logs every RPC call at info. Runtime logs still print.
    env: { LOG_LEVEL: process.env.LOG_LEVEL ?? "warn" },
  },
})
