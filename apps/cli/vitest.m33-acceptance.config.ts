import { defineConfig } from "vitest/config";

/**
 * Kline M3.3 acceptance suite — real-CLI restart scenarios.
 *
 * Runs the built CLI (apps/cli/dist/index.js) through tuistory PTYs against a
 * live LiteLLM provider. Each scenario performs real process restarts, so the
 * timeouts are generous (minutes, not seconds).
 */
export default defineConfig({
	test: {
		environment: "node",
		include: ["src/kline-m33-acceptance.tuistory.e2e.test.ts"],
		testTimeout: 20 * 60_000,
		hookTimeout: 120_000,
		fileParallelism: false,
	},
});
