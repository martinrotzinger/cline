import { describe, expect, it, vi } from "vitest";
import {
	createContextBar,
	formatStatusBarUsageText,
	resolveContextBarFilledForeground,
	resolveModelDisplayName,
	resolveModelMaxInputTokens,
} from "./status-bar";

vi.mock("@opentui/react", () => ({
	useTerminalDimensions: () => ({ width: 80, height: 24 }),
}));

describe("createContextBar", () => {
	it("keeps a stable width while changing segment lengths", () => {
		expect(createContextBar(0, 100)).toEqual({
			filled: "",
			empty: "\u2588\u2588\u2588\u2588\u2588\u2588",
		});
		expect(createContextBar(50, 100)).toEqual({
			filled: "\u2588\u2588\u2588",
			empty: "\u2588\u2588\u2588",
		});
		expect(createContextBar(100, 100)).toEqual({
			filled: "\u2588\u2588\u2588\u2588\u2588\u2588",
			empty: "",
		});
	});

	it("shows a non-empty fill when usage is above zero", () => {
		expect(createContextBar(7_000, 1_000_000)).toEqual({
			filled: "\u2588",
			empty: "\u2588\u2588\u2588\u2588\u2588",
		});
	});

	it("reserves the final segment for usage at or above the limit", () => {
		expect(createContextBar(999_999, 1_000_000)).toEqual({
			filled: "\u2588\u2588\u2588\u2588\u2588",
			empty: "\u2588",
		});
		expect(createContextBar(1_000_000, 1_000_000)).toEqual({
			filled: "\u2588\u2588\u2588\u2588\u2588\u2588",
			empty: "",
		});
	});

	it("uses explicit white when terminal foreground would inherit gray", () => {
		expect(resolveContextBarFilledForeground(undefined)).toBe("#ffffff");
		expect(resolveContextBarFilledForeground("#1a1a1a")).toBe("#1a1a1a");
	});
});

describe("formatStatusBarUsageText", () => {
	it("includes cost when usage cost is visible", () => {
		expect(
			formatStatusBarUsageText({
				totalTokens: 12_345,
				totalCost: 0.123,
				providerId: "cline",
			}),
		).toBe("(12,345) $0.12");
	});

	it("rounds cost to two decimals even when tiny", () => {
		expect(
			formatStatusBarUsageText({
				totalTokens: 12_345,
				totalCost: 0.0004,
				providerId: "cline",
			}),
		).toBe("(12,345) $0.00");
	});

	it("hides cost entirely for subscription providers", () => {
		expect(
			formatStatusBarUsageText({
				totalTokens: 12_345,
				totalCost: 0.123,
				providerId: "cline-pass",
			}),
		).toBe("(12,345)");
	});

	it("renders used / total (pct%) when a context limit is known", () => {
		expect(
			formatStatusBarUsageText({
				totalTokens: 48_231,
				totalCost: 0.123,
				providerId: "openai-compatible",
				maxInputTokens: 262_144,
			}),
		).toBe("48.2k / 262.1k (18%) $0.12");
	});

	it("clamps the percentage at 100 when usage exceeds the limit", () => {
		expect(
			formatStatusBarUsageText({
				totalTokens: 300_000,
				totalCost: 0,
				providerId: "openai-compatible",
				maxInputTokens: 262_144,
			}),
		).toBe("300k / 262.1k (100%) $0.00");
	});

	it("keeps the raw count when the limit is missing or invalid", () => {
		expect(
			formatStatusBarUsageText({
				totalTokens: 12_345,
				totalCost: 0,
				providerId: "openai-compatible",
				maxInputTokens: undefined,
			}),
		).toBe("(12,345) $0.00");
		expect(
			formatStatusBarUsageText({
				totalTokens: 12_345,
				totalCost: 0,
				providerId: "openai-compatible",
				maxInputTokens: 0,
			}),
		).toBe("(12,345) $0.00");
	});
});

describe("resolveModelMaxInputTokens", () => {
	it("uses valid catalog data for a known model", () => {
		expect(
			resolveModelMaxInputTokens({
				providerId: "anthropic",
				modelId: "claude-sonnet-4-6",
				knownModels: {
					"claude-sonnet-4-6": {
						id: "claude-sonnet-4-6",
						maxInputTokens: 200_000,
					},
				},
			}),
		).toBe(200_000);
	});

	it("keeps the core's overhead margin for a contextWindow-only catalog entry", () => {
		expect(
			resolveModelMaxInputTokens({
				modelId: "claude-test",
				knownModels: {
					"claude-test": { id: "claude-test", contextWindow: 400_000 },
				},
			}),
		).toBe(360_000);
	});

	it("caps an explicit input budget by the model's context window", () => {
		expect(
			resolveModelMaxInputTokens({
				modelId: "claude-test",
				knownModels: {
					"claude-test": {
						id: "claude-test",
						maxInputTokens: 300_000,
						contextWindow: 256_000,
					},
				},
			}),
		).toBe(256_000);
	});

	it("uses the configured context window for a custom model without a catalog entry", () => {
		expect(
			resolveModelMaxInputTokens({
				providerId: "openai-compatible",
				modelId: "mimo-flash",
				knownModels: {},
				configuredContextWindow: 262_144,
			}),
		).toBe(262_144);
	});

	it("prefers the configured limit over conflicting catalog data", () => {
		expect(
			resolveModelMaxInputTokens({
				modelId: "mimo-flash",
				knownModels: {
					"mimo-flash": { id: "mimo-flash", maxInputTokens: 128_000 },
				},
				configuredContextWindow: 262_144,
			}),
		).toBe(262_144);
	});

	it("returns no limit when nothing is known instead of inventing capacity", () => {
		expect(
			resolveModelMaxInputTokens({
				providerId: "openai-compatible",
				modelId: "mimo-flash",
				knownModels: {},
			}),
		).toBeUndefined();
		expect(
			resolveModelMaxInputTokens({
				providerId: "openai-compatible",
				modelId: "mimo-flash",
			}),
		).toBeUndefined();
	});

	it("follows a model switch to a different context size", () => {
		const knownModels = {
			small: { id: "small", maxInputTokens: 32_000 },
			large: { id: "large", maxInputTokens: 400_000 },
		};
		expect(resolveModelMaxInputTokens({ modelId: "small", knownModels })).toBe(
			32_000,
		);
		expect(resolveModelMaxInputTokens({ modelId: "large", knownModels })).toBe(
			400_000,
		);
	});

	it("falls back to the bare catalog key when the model id carries a provider prefix", () => {
		expect(
			resolveModelMaxInputTokens({
				modelId: "anthropic/claude-sonnet-4-6",
				knownModels: {
					"claude-sonnet-4-6": {
						id: "claude-sonnet-4-6",
						maxInputTokens: 200_000,
					},
				},
			}),
		).toBe(200_000);
	});

	it("treats invalid configured context windows as absent", () => {
		const knownModels = {
			"mimo-flash": { id: "mimo-flash", maxInputTokens: 128_000 },
		};
		for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(
				resolveModelMaxInputTokens({
					modelId: "mimo-flash",
					knownModels,
					configuredContextWindow: invalid,
				}),
			).toBe(128_000);
			expect(
				resolveModelMaxInputTokens({
					modelId: "mimo-flash",
					configuredContextWindow: invalid,
				}),
			).toBeUndefined();
		}
	});

	it("honors an active provider-config snapshot and ignores a stale one", () => {
		expect(
			resolveModelMaxInputTokens({
				providerId: "openai-compatible",
				modelId: "mimo-flash",
				providerConfig: {
					providerId: "openai-compatible",
					maxInputTokens: 131_072,
				},
			}),
		).toBe(131_072);
		expect(
			resolveModelMaxInputTokens({
				providerId: "openai-compatible",
				modelId: "mimo-flash",
				providerConfig: { providerId: "ollama", maxInputTokens: 131_072 },
			}),
		).toBeUndefined();
	});
});

describe("resolveModelDisplayName", () => {
	it("uses the friendly model name with a ClinePass prefix", () => {
		expect(
			resolveModelDisplayName({
				providerId: "cline-pass",
				modelId: "zai/glm-5.2",
				knownModels: {
					"zai/glm-5.2": { name: "GLM 5.2" },
				},
			}),
		).toBe("ClinePass: GLM 5.2");
	});

	it("falls back to the bare model id with a ClinePass prefix when unknown", () => {
		expect(
			resolveModelDisplayName({
				providerId: "cline-pass",
				modelId: "zai/glm-5.2",
			}),
		).toBe("ClinePass: glm-5.2");
	});

	it("keeps the reasoning effort next to the model name", () => {
		expect(
			resolveModelDisplayName({
				providerId: "cline-pass",
				modelId: "zai/glm-5.2",
				knownModels: {
					"zai/glm-5.2": { name: "GLM 5.2" },
				},
				thinking: true,
				reasoningEffort: "high",
			}),
		).toBe("ClinePass: GLM 5.2 (high)");
	});

	it("uses the friendly model name for non-ClinePass providers", () => {
		expect(
			resolveModelDisplayName({
				providerId: "cline",
				modelId: "zai/glm-5.2",
				knownModels: {
					"zai/glm-5.2": { name: "GLM 5.2" },
				},
			}),
		).toBe("GLM 5.2");
	});
});
