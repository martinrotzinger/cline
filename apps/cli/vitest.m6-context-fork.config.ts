import { defineConfig } from "vitest/config";

/**
 * Kline M6 context-fork acceptance suite — productive fork strategy against a
 * real CLI work order, on BOTH runtime backends (local host + real hub).
 *
 * Runs the built CLI (apps/cli/dist/index.js) through tuistory PTYs against a
 * live LiteLLM provider with a fully isolated data tree and dedicated hub
 * ports (39774 local / 39775 hub). Timeouts are generous (minutes, not
 * seconds); the two backend suites run sequentially (fileParallelism off).
 */
export default defineConfig({
	test: {
		environment: "node",
		include: ["src/kline-m6-context-fork.tuistory.e2e.test.ts"],
		testTimeout: 20 * 60_000,
		hookTimeout: 240_000,
		fileParallelism: false,
	},
});
