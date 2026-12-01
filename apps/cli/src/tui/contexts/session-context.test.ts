import { describe, expect, it } from "vitest";
import {
	nextContextSizeAfterCompaction,
	nextUsageTokenDisplay,
} from "./session-context";

describe("nextUsageTokenDisplay", () => {
	it("uses streaming input tokens as an absolute context size", () => {
		let displayedTokens = 0;

		displayedTokens = nextUsageTokenDisplay(displayedTokens, {
			inputTokens: 633_000,
			outputTokens: 31_000,
		});
		displayedTokens = nextUsageTokenDisplay(displayedTokens, {
			inputTokens: 934_000,
			outputTokens: 266_000,
		});

		expect(displayedTokens).toBe(934_000);
	});

	it("ignores output-only usage events for the context size display", () => {
		expect(
			nextUsageTokenDisplay(633_000, {
				outputTokens: 31_000,
			}),
		).toBe(633_000);
	});
});

describe("nextContextSizeAfterCompaction", () => {
	it("lowers the displayed context size after a compaction", () => {
		expect(
			nextContextSizeAfterCompaction(200_000, {
				before: 400_000,
				after: 80_000,
			}),
		).toBe(40_000);
	});

	it("keeps the previous reading when no usable estimate exists", () => {
		expect(nextContextSizeAfterCompaction(200_000, undefined)).toBe(200_000);
		expect(
			nextContextSizeAfterCompaction(200_000, { before: 0, after: 10_000 }),
		).toBe(200_000);
		expect(
			nextContextSizeAfterCompaction(200_000, {
				before: 400_000,
				after: Number.NaN,
			}),
		).toBe(200_000);
		expect(
			nextContextSizeAfterCompaction(0, { before: 400_000, after: 80_000 }),
		).toBe(0);
	});

	it("allows the reading to grow when the summary outweighs the transcript", () => {
		expect(
			nextContextSizeAfterCompaction(1_000, { before: 500, after: 1_300 }),
		).toBe(2_600);
	});
});
