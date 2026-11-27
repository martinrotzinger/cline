import { describe, expect, it } from "bun:test";
import {
	buildSubagentMetadata,
	mergeSubagentMetadata,
	readSubagentMetadata,
} from "./team-child-session-manager";

describe("subagent session metadata persistence (M3.3)", () => {
	it("writes only provided fields", () => {
		expect(buildSubagentMetadata({})).toEqual({});
		expect(
			buildSubagentMetadata({
				role: "context",
				contextPackageId: "pkg_1",
			}),
		).toEqual({ subagentRole: "context", contextPackageId: "pkg_1" });
		expect(
			buildSubagentMetadata({
				usage: { inputTokens: 10, outputTokens: 5, totalCost: 0.01 },
				iterations: 2,
			}),
		).toEqual({
			subagentUsage: { inputTokens: 10, outputTokens: 5, totalCost: 0.01 },
			subagentIterations: 2,
		});
	});

	it("merges into existing metadata without dropping unknown keys", () => {
		const merged = mergeSubagentMetadata(
			{ title: "My agent", historyOrigin: { mode: "subagent" } },
			{ role: "worker", iterations: 7 },
		);
		expect(merged.title).toBe("My agent");
		expect(merged.historyOrigin).toEqual({ mode: "subagent" });
		expect(merged.subagentRole).toBe("worker");
		expect(merged.subagentIterations).toBe(7);
	});

	it("round-trips through the reader and rejects malformed values", () => {
		const written = buildSubagentMetadata({
			role: "context",
			contextPackageId: "pkg_9",
			usage: { inputTokens: 1, outputTokens: 2 },
			iterations: 3,
		});
		const read = readSubagentMetadata(written);
		expect(read).toEqual({
			role: "context",
			contextPackageId: "pkg_9",
			usage: { inputTokens: 1, outputTokens: 2 },
			iterations: 3,
		});
		expect(readSubagentMetadata({ subagentRole: "boss" }).role).toBeUndefined();
		expect(
			readSubagentMetadata({ subagentIterations: "many" }).iterations,
		).toBeUndefined();
		expect(readSubagentMetadata(null).role).toBeUndefined();
	});
});
