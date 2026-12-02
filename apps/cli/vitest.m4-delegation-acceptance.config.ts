import { defineConfig } from "vitest/config";

/**
 * Kline M4 delegation acceptance suite — mode "always" against a real CLI
 * work order. Runs the built CLI (apps/cli/dist/index.js) through tuistory
 * PTYs against a live LiteLLM provider with a fully isolated data tree and
 * hub port. Timeouts are generous (minutes, not seconds).
 */
export default defineConfig({
	test: {
		environment: "node",
		include: ["src/kline-m4-delegation-acceptance.tuistory.e2e.test.ts"],
		testTimeout: 20 * 60_000,
		hookTimeout: 120_000,
		fileParallelism: false,
	},
});
