import { describe, expect, it } from "vitest";
import {
	BUDGET_CONSERVATIVE_TRIGGER_RATIO,
	BUDGET_FALLBACK_MAX_INPUT_TOKENS,
	BUDGET_TRIGGER_RATIO,
	resolveContextBudget,
} from "./context-budget";

const SMALL_WINDOW = 8_000;

describe("resolveContextBudget — source precedence", () => {
	it("uses full provider metadata when the provider reports complete limits", () => {
		const budget = resolveContextBudget({
			inputs: [
				{
					source: "provider-runtime",
					candidate: { maxInputTokens: 180_000, maxOutputTokens: 32_000 },
				},
			],
		});
		expect(budget.maxInputTokens).toBe(180_000);
		expect(budget.source).toBe("provider-runtime");
		expect(budget.conservative).toBe(false);
		expect(budget.reservedOutputTokens).toBe(32_000);
		expect(budget.details.warnings).toEqual([]);
	});

	it("falls back conservatively when the provider reports no limits", () => {
		const budget = resolveContextBudget({
			inputs: [{ source: "provider-runtime", candidate: {} }],
		});
		expect(budget.source).toBe("conservative-fallback");
		expect(budget.conservative).toBe(true);
		expect(budget.maxInputTokens).toBe(BUDGET_FALLBACK_MAX_INPUT_TOKENS);
		// Not unbounded, and stated out loud rather than assumed silently.
		expect(budget.details.warnings).toHaveLength(1);
		expect(budget.details.warnings[0]).toContain("No source reported");
	});

	it("treats null limits from the provider as absent, not as zero or unlimited", () => {
		const budget = resolveContextBudget({
			inputs: [
				{
					source: "provider-runtime",
					candidate: {
						maxInputTokens: null as unknown as number,
						maxOutputTokens: null as unknown as number,
					},
				},
			],
		});
		expect(budget.maxInputTokens).toBe(BUDGET_FALLBACK_MAX_INPUT_TOKENS);
		expect(budget.reservedOutputTokens).toBeGreaterThan(0);
		expect(budget.conservative).toBe(true);
	});

	it("lets an explicit user limit override missing metadata", () => {
		const budget = resolveContextBudget({
			inputs: [
				{
					source: "user-explicit",
					candidate: { maxInputTokens: SMALL_WINDOW },
				},
				{ source: "provider-runtime", candidate: {} },
				{ source: "model-metadata", candidate: {} },
			],
		});
		expect(budget.maxInputTokens).toBe(SMALL_WINDOW);
		expect(budget.source).toBe("user-explicit");
		expect(budget.conservative).toBe(false);
	});

	it("prefers an explicit user limit over metadata that reports more", () => {
		const budget = resolveContextBudget({
			inputs: [
				{
					source: "user-explicit",
					candidate: { maxInputTokens: SMALL_WINDOW },
				},
				{
					source: "model-metadata",
					candidate: { maxInputTokens: 200_000 },
				},
			],
		});
		expect(budget.maxInputTokens).toBe(SMALL_WINDOW);
		expect(budget.source).toBe("user-explicit");
		expect(budget.details.conflicts).toHaveLength(1);
		expect(budget.details.conflicts[0].source).toBe("model-metadata");
	});

	it("uses the smaller limit when runtime metadata and a catalog disagree", () => {
		// The real case: upstream claims 262144, LiteLLM enforces 180000.
		const budget = resolveContextBudget({
			inputs: [
				{
					source: "provider-runtime",
					candidate: { maxInputTokens: 180_000 },
				},
				{
					source: "model-metadata",
					candidate: { maxInputTokens: 262_144 },
				},
			],
		});
		expect(budget.maxInputTokens).toBe(180_000);
		expect(budget.source).toBe("provider-runtime");
		expect(budget.details.warnings.some((w) => w.includes("conflict"))).toBe(
			true,
		);
	});

	it("lowers a larger runtime limit to a smaller catalog limit", () => {
		const budget = resolveContextBudget({
			inputs: [
				{
					source: "provider-runtime",
					candidate: { maxInputTokens: 1_000_000 },
				},
				{
					source: "model-metadata",
					candidate: { maxInputTokens: 60_000 },
				},
			],
		});
		expect(budget.maxInputTokens).toBe(60_000);
		expect(budget.source).toBe("model-metadata");
	});

	it("ignores non-positive, NaN and infinite limits", () => {
		for (const bogus of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			const budget = resolveContextBudget({
				inputs: [
					{ source: "user-explicit", candidate: { maxInputTokens: bogus } },
				],
			});
			expect(budget.maxInputTokens).toBe(BUDGET_FALLBACK_MAX_INPUT_TOKENS);
			expect(budget.source).toBe("conservative-fallback");
		}
	});

	it("derives the prompt budget from a reported context window", () => {
		const budget = resolveContextBudget({
			inputs: [
				{
					source: "model-metadata",
					candidate: { contextWindow: 100_000 },
				},
			],
		});
		// A total window is not fully usable as prompt budget.
		expect(budget.maxInputTokens).toBe(90_000);
		expect(budget.contextWindow).toBe(100_000);
	});

	it("reports every contributing source in diagnostics", () => {
		const budget = resolveContextBudget({
			inputs: [
				{ source: "user-explicit", candidate: {} },
				{ source: "provider-runtime", candidate: { maxInputTokens: 40_000 } },
				{ source: "model-metadata", candidate: { maxInputTokens: 50_000 } },
			],
		});
		expect(budget.details.consideredSources).toEqual([
			"provider-runtime",
			"model-metadata",
		]);
	});
});

describe("resolveContextBudget — reserves and trigger", () => {
	it("reserves output, safety margin and the coming turn below the limit", () => {
		const budget = resolveContextBudget({
			inputs: [
				{
					source: "provider-runtime",
					candidate: { maxInputTokens: 180_000, maxOutputTokens: 32_000 },
				},
			],
			safetyReserveTokens: 10_000,
			expectedNextTurnTokens: 6_000,
			enforceReserves: true,
		});
		expect(budget.reservedOutputTokens).toBe(32_000);
		expect(budget.safetyReserveTokens).toBe(10_000);
		expect(budget.expectedNextTurnTokens).toBe(6_000);
		// 180000 * 0.9 = 162000, but reserves (48000) pull it to 132000.
		expect(budget.effectiveTriggerTokens).toBe(132_000);
		expect(budget.effectiveTriggerTokens).toBeLessThan(budget.maxInputTokens);
	});

	it("keeps the ratio trigger when reserves are not enforced", () => {
		const budget = resolveContextBudget({
			inputs: [
				{ source: "provider-runtime", candidate: { maxInputTokens: 100_000 } },
			],
		});
		// The ratio policy stays authoritative; reserves are still reported.
		expect(budget.effectiveTriggerTokens).toBe(90_000);
		expect(budget.reservedOutputTokens).toBe(10_000);
	});

	it("derives an output reserve when the provider reports none", () => {
		const budget = resolveContextBudget({
			inputs: [
				{
					source: "provider-runtime",
					candidate: { maxInputTokens: 100_000 },
				},
			],
		});
		expect(budget.reservedOutputTokens).toBe(10_000);
		expect(budget.safetyReserveTokens).toBe(8_192);
		expect(budget.expectedNextTurnTokens).toBeGreaterThanOrEqual(2_048);
	});

	it("triggers earlier for a conservative budget than for a known one", () => {
		const known = resolveContextBudget({
			inputs: [
				{
					source: "provider-runtime",
					candidate: { maxInputTokens: 100_000 },
				},
			],
			safetyReserveTokens: 1_000,
			expectedNextTurnTokens: 2_048,
		});
		const unknown = resolveContextBudget({
			inputs: [{ source: "provider-runtime", candidate: {} }],
			fallbackMaxInputTokens: 100_000,
			safetyReserveTokens: 1_000,
			expectedNextTurnTokens: 2_048,
		});
		expect(unknown.effectiveTriggerTokens).toBeLessThan(
			known.effectiveTriggerTokens,
		);
		expect(known.effectiveTriggerTokens).toBeLessThanOrEqual(
			Math.floor(100_000 * BUDGET_TRIGGER_RATIO),
		);
		expect(unknown.effectiveTriggerTokens).toBeLessThanOrEqual(
			Math.floor(100_000 * BUDGET_CONSERVATIVE_TRIGGER_RATIO),
		);
	});

	it("keeps a small artificial window usable with non-zero reserves", () => {
		// Artificial 4k window: reserves must scale down, never eat the budget.
		const budget = resolveContextBudget({
			inputs: [
				{ source: "user-explicit", candidate: { maxInputTokens: 4_000 } },
			],
		});
		expect(budget.maxInputTokens).toBe(4_000);
		expect(budget.effectiveTriggerTokens).toBeGreaterThan(0);
		expect(budget.effectiveTriggerTokens).toBeLessThan(budget.maxInputTokens);
		const reserveTotal =
			budget.reservedOutputTokens +
			budget.safetyReserveTokens +
			budget.expectedNextTurnTokens;
		// Reserves may be capped at half the window, never more.
		expect(
			reserveTotal <= 2_000 || budget.effectiveTriggerTokens >= 2_000,
		).toBe(true);
	});

	it("clamps an absurd next-turn estimate to a quarter of the window", () => {
		const budget = resolveContextBudget({
			inputs: [
				{ source: "user-explicit", candidate: { maxInputTokens: 8_000 } },
			],
			expectedNextTurnTokens: 1_000_000,
		});
		expect(budget.expectedNextTurnTokens).toBeLessThanOrEqual(2_048);
		expect(budget.expectedNextTurnTokens).toBeGreaterThan(0);
		expect(budget.effectiveTriggerTokens).toBeGreaterThan(0);
	});
});
