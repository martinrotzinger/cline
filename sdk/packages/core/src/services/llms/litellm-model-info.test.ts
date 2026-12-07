/**
 * Phase 2 integration tests for LiteLLM `/model/info` model metadata.
 *
 * These run against a simulated gateway (stubbed `fetch`) and assert two
 * things end to end:
 *
 *  1. What `resolveProviderConfig()` contributes to the known-model map.
 *  2. What effective context budget `resolveContextBudget()` — the single
 *     budget the auto-compaction path uses — derives from that metadata.
 *
 * A verified limit must reproduce the established threshold (`0.9` of the
 * limit). A limit that could not be verified must stay recognisable as
 * conservative: `budget.conservative === true`, the 0.7 trigger, and a warning
 * naming the fallback. No estimate may be presented as a measured limit.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BUDGET_FALLBACK_MAX_INPUT_TOKENS,
	BUDGET_TRIGGER_RATIO,
	resolveContextBudget,
} from "../../extensions/context/context-budget";
import {
	clearLiveModelsCatalogCache,
	clearPrivateModelsCatalogCache,
	isPrivateModelCatalogProvider,
	resolveProviderConfig,
} from "./provider-defaults";
import type { ModelInfo } from "./provider-settings";

afterEach(() => {
	clearLiveModelsCatalogCache();
	clearPrivateModelsCatalogCache();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const jsonResponse = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

/**
 * Simulated LiteLLM gateway.
 *
 * The queue is consumed one call at a time and the last entry repeats, so a
 * test can model "404 on /v1/model/info, then 200 on /model/info" as a two-item
 * queue. A function form is evaluated per call, which lets a single test change
 * the gateway's answer mid-session (model switch).
 */
function stubGateway(
	responses: Array<Response | ((url: string) => Response)>,
): ReturnType<typeof vi.fn> {
	let index = 0;
	const fetchMock = vi.fn(async (url: string) => {
		const entry = responses[Math.min(index, responses.length - 1)];
		index += 1;
		return typeof entry === "function" ? entry(url) : entry.clone();
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

const openAiCompatibleConfig = (baseUrl: string, modelId = "gpt-4o-mini") => ({
	providerId: "openai-compatible" as const,
	modelId,
	apiKey: "gateway-key",
	baseUrl,
});

/** Same resolution the compaction path applies before calling the resolver. */
function budgetFromModelInfo(info: ModelInfo | undefined) {
	return resolveContextBudget({
		inputs: [
			{
				source: "provider-runtime",
				candidate: {
					maxInputTokens: info?.maxInputTokens,
					contextWindow: info?.contextWindow,
					maxOutputTokens: info?.maxTokens,
				},
			},
		],
	});
}

async function resolveOpenAiCompatible(
	baseUrl: string,
	modelId = "gpt-4o-mini",
): Promise<Record<string, ModelInfo> | undefined> {
	const resolved = await resolveProviderConfig(
		"openai-compatible",
		{ cacheTtlMs: 0, loadPrivateOnAuth: true },
		openAiCompatibleConfig(baseUrl, modelId),
	);
	return resolved?.knownModels;
}

describe("LiteLLM metadata on the openai-compatible provider", () => {
	it("is discovered without hard-coding the provider id", () => {
		// Eligibility comes from the manifest capability, not a name match.
		expect(isPrivateModelCatalogProvider("openai-compatible")).toBe(true);
	});

	it.each([
		"openrouter",
		"requesty",
		"openai-native",
	])("does not probe the shared service %s", (providerId) => {
		expect(isPrivateModelCatalogProvider(providerId)).toBe(false);
	});

	it("keeps a verified input limit and applies the established 0.9 threshold", async () => {
		stubGateway([
			jsonResponse({
				data: [
					{
						model_name: "gpt-4o-mini",
						litellm_params: { model: "openai/gpt-4o-mini" },
						model_info: {
							max_input_tokens: 128_000,
							max_output_tokens: 16_384,
						},
					},
				],
			}),
		]);

		const models = await resolveOpenAiCompatible("http://gateway.test:4000");
		const info = models?.["gpt-4o-mini"];

		expect(info?.maxInputTokens).toBe(128_000);
		expect(info?.maxTokens).toBe(16_384);
		expect(info?.metadata?.limitsSource).toBe("litellm-model-info");
		expect(info?.metadata?.limitsInputSource).toBe("explicit-input");

		const budget = budgetFromModelInfo(info);
		expect(budget.conservative).toBe(false);
		expect(budget.source).toBe("provider-runtime");
		expect(budget.maxInputTokens).toBe(128_000);
		// Established threshold preserved for a known limit.
		expect(budget.effectiveTriggerTokens / budget.maxInputTokens).toBeCloseTo(
			BUDGET_TRIGGER_RATIO,
			5,
		);
	});

	it("treats a payload without model_info as unknown instead of inventing a limit", async () => {
		stubGateway([
			jsonResponse({
				data: [
					{ model_name: "mystery-model", litellm_params: { model: "x/y" } },
				],
			}),
		]);

		const models = await resolveOpenAiCompatible(
			"http://gateway.test:4000",
			"mystery-model",
		);
		const info = models?.["mystery-model"];

		expect(info).toBeDefined();
		expect(info?.maxInputTokens).toBeUndefined();
		expect(info?.metadata?.limitsInputSource).toBe("none");

		const budget = budgetFromModelInfo(info);
		expect(budget.conservative).toBe(true);
		expect(budget.maxInputTokens).toBe(BUDGET_FALLBACK_MAX_INPUT_TOKENS);
		expect(budget.details.warnings.join(" ")).toMatch(/No source reported/i);
	});

	it("maps an unknown model to no metadata at all", async () => {
		stubGateway([
			jsonResponse({
				data: [
					{
						model_name: "known-model",
						model_info: { max_input_tokens: 32_000 },
					},
				],
			}),
		]);

		const models = await resolveOpenAiCompatible(
			"http://gateway.test:4000",
			"never-declared-model",
		);

		expect(models?.["never-declared-model"]).toBeUndefined();
		const budget = budgetFromModelInfo(models?.["never-declared-model"]);
		expect(budget.conservative).toBe(true);
	});
});

describe("limit interpretation", () => {
	it("resolves a model alias, the upstream id, and the bare upstream id", async () => {
		stubGateway([
			jsonResponse({
				data: [
					{
						model_name: "my-alias",
						litellm_params: { model: "openai/gpt-4o" },
						model_info: { max_input_tokens: 200_000 },
					},
				],
			}),
		]);

		const models = await resolveOpenAiCompatible(
			"http://gateway.test:4000",
			"my-alias",
		);

		expect(Object.keys(models ?? {}).sort()).toEqual([
			"gpt-4o",
			"my-alias",
			"openai/gpt-4o",
		]);
		for (const id of ["my-alias", "openai/gpt-4o", "gpt-4o"]) {
			expect(models?.[id]?.maxInputTokens).toBe(200_000);
		}
		expect(budgetFromModelInfo(models?.["my-alias"]).maxInputTokens).toBe(
			200_000,
		);
	});

	it("resolves a window/input disagreement to the smaller, safer value", async () => {
		stubGateway([
			jsonResponse({
				data: [
					{
						model_name: "conflicted",
						model_info: {
							// A window that disagrees with the prompt budget: the
							// budget is bounded by the smaller of the two.
							max_input_tokens: 400_000,
							context_window: 100_000,
						},
					},
				],
			}),
		]);

		const models = await resolveOpenAiCompatible(
			"http://gateway.test:4000",
			"conflicted",
		);
		const info = models?.conflicted;

		expect(info?.maxInputTokens).toBe(400_000);
		expect(info?.contextWindow).toBe(100_000);

		const budget = budgetFromModelInfo(info);
		// The window includes output, so it bounds the usable prompt budget.
		expect(budget.maxInputTokens).toBe(100_000);
	});

	it("reports a cross-source conflict and keeps the smaller limit", () => {
		// Two sources disagreeing by more than the conflict threshold is what
		// the resolver can actually detect: the gateway says 400K, the catalog
		// says 100K. The smaller limit wins and the disagreement is recorded.
		const budget = resolveContextBudget({
			inputs: [
				{
					source: "provider-runtime",
					candidate: { maxInputTokens: 400_000 },
				},
				{
					source: "model-metadata",
					candidate: { maxInputTokens: 100_000 },
				},
			],
		});

		expect(budget.maxInputTokens).toBe(100_000);
		expect(budget.source).toBe("model-metadata");
		expect(budget.details.conflicts).toEqual([
			expect.objectContaining({
				source: "provider-runtime",
				value: 400_000,
				winnerSource: "model-metadata",
				winnerValue: 100_000,
			}),
		]);
		expect(budget.details.warnings.join(" ")).toMatch(/conflict/i);
	});

	it("maps a lone context window to the window, flagged as derived", async () => {
		stubGateway([
			jsonResponse({
				data: [
					{
						model_name: "window-only",
						model_info: { context_window: 200_000 },
					},
				],
			}),
		]);

		const info = (
			await resolveOpenAiCompatible("http://gateway.test:4000", "window-only")
		)?.["window-only"];

		// `context_window` is the total window, not a prompt budget, so the
		// provenance records that it was derived rather than measured. This is
		// the same interpretation already applied to catalogue entries that
		// publish only a window.
		expect(info?.metadata?.limitsInputSource).toBe("derived-total");
		expect(info?.contextWindow).toBe(200_000);
		expect(info?.maxInputTokens).toBe(200_000);

		const budget = budgetFromModelInfo(info);
		expect(budget.conservative).toBe(false);
		expect(budget.contextWindow).toBe(200_000);
		expect(budget.maxInputTokens).toBe(200_000);
	});

	it("does not use max_tokens as an input budget when an output cap exists", async () => {
		stubGateway([
			jsonResponse({
				data: [
					{
						model_name: "ambiguous",
						model_info: { max_tokens: 200_000, max_output_tokens: 8_192 },
					},
				],
			}),
		]);

		const info = (
			await resolveOpenAiCompatible("http://gateway.test:4000", "ambiguous")
		)?.ambiguous;

		// `max_tokens` alongside a real output cap is redundant, not an input
		// window: nothing verified the prompt budget, so stay conservative.
		expect(info?.maxInputTokens).toBeUndefined();
		expect(info?.maxTokens).toBe(8_192);
		expect(budgetFromModelInfo(info).conservative).toBe(true);
	});

	it("flags a lone max_tokens as ambiguous rather than verified", async () => {
		stubGateway([
			jsonResponse({
				data: [
					{
						model_name: "lone-max-tokens",
						model_info: { max_tokens: 64_000 },
					},
				],
			}),
		]);

		const info = (
			await resolveOpenAiCompatible(
				"http://gateway.test:4000",
				"lone-max-tokens",
			)
		)?.["lone-max-tokens"];

		expect(info?.maxInputTokens).toBe(64_000);
		expect(info?.metadata?.limitsInputSource).toBe("ambiguous-max-tokens");
	});
});

describe("failure modes never block model use", () => {
	it.each([404, 500])("falls back cleanly on HTTP %i", async (status) => {
		const fetchMock = stubGateway([new Response("nope", { status })]);

		const models = await resolveOpenAiCompatible("http://gateway.test:4000");

		expect(fetchMock).toHaveBeenCalled();
		// Non-strict mode: a broken metadata endpoint must not block the model.
		expect(models?.["gpt-4o-mini"]).toBeUndefined();
		expect(budgetFromModelInfo(models?.["gpt-4o-mini"]).conservative).toBe(
			true,
		);
	});

	it("falls back cleanly on a timeout", async () => {
		vi.useFakeTimers();
		try {
			vi.stubGlobal(
				"fetch",
				vi.fn(
					(_input: string, init: RequestInit) =>
						new Promise<Response>((_resolve, reject) => {
							init.signal?.addEventListener(
								"abort",
								() => reject(new Error("The operation was aborted")),
								{ once: true },
							);
						}),
				),
			);

			const pending = resolveProviderConfig(
				"openai-compatible",
				{ cacheTtlMs: 0, loadPrivateOnAuth: true },
				openAiCompatibleConfig("http://gateway.test:4000"),
			);
			// Advance past every request timeout so all attempts abort.
			await vi.runAllTimersAsync();
			const resolved = await pending;

			// A stalled metadata endpoint must not block the model: no limits
			// are claimed, so compaction stays on the conservative fallback.
			expect(resolved?.knownModels?.["gpt-4o-mini"]).toBeUndefined();
			expect(
				budgetFromModelInfo(resolved?.knownModels?.["gpt-4o-mini"])
					.conservative,
			).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("ignores an endpoint that answers with the /v1/models shape", async () => {
		stubGateway([
			jsonResponse({ object: "list", data: [{ id: "some-model" }] }),
		]);

		const models = await resolveOpenAiCompatible("http://gateway.test:4000");

		// Right status, wrong shape: not a LiteLLM gateway. The foreign ids are
		// not ingested, and the provider keeps the documented 128K default so
		// other OpenAI-compatible servers behave exactly as before.
		expect(models?.["some-model"]).toBeUndefined();
		expect(models?.["gpt-4o"]?.maxInputTokens).toBe(128_000);
		expect(models?.["gpt-4o"]?.metadata?.limitsSource).toBeUndefined();
	});

	it("does not probe when no base URL is configured", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		await resolveProviderConfig(
			"openai-compatible",
			{ cacheTtlMs: 0, loadPrivateOnAuth: true },
			{ providerId: "openai-compatible", modelId: "gpt-4o-mini", apiKey: "k" },
		);

		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("does not probe without an API key", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		await resolveProviderConfig(
			"openai-compatible",
			{ cacheTtlMs: 0, loadPrivateOnAuth: true },
			{
				providerId: "openai-compatible",
				modelId: "gpt-4o-mini",
				baseUrl: "http://gateway.test:4000",
			},
		);

		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("metadata tracking across a session", () => {
	it("picks up new metadata after the model changes mid-session", async () => {
		stubGateway([
			() =>
				jsonResponse({
					data: [
						{
							model_name: "small-model",
							model_info: { max_input_tokens: 32_000 },
						},
						{
							model_name: "large-model",
							model_info: { max_input_tokens: 500_000 },
						},
					],
				}),
		]);

		const small = await resolveProviderConfig(
			"openai-compatible",
			{ cacheTtlMs: 0, loadPrivateOnAuth: true },
			openAiCompatibleConfig("http://gateway.test:4000", "small-model"),
		);
		expect(
			budgetFromModelInfo(small?.knownModels?.["small-model"]).maxInputTokens,
		).toBe(32_000);

		// Switching to a larger model must not keep the old, smaller budget.
		const large = await resolveProviderConfig(
			"openai-compatible",
			{ cacheTtlMs: 0, loadPrivateOnAuth: true },
			openAiCompatibleConfig("http://gateway.test:4000", "large-model"),
		);
		expect(
			budgetFromModelInfo(large?.knownModels?.["large-model"]).maxInputTokens,
		).toBe(500_000);
	});

	it("re-reads metadata when the gateway's answer changes for the same model", async () => {
		let limit = 64_000;
		stubGateway([
			() =>
				jsonResponse({
					data: [
						{
							model_name: "rerated-model",
							model_info: { max_input_tokens: limit },
						},
					],
				}),
		]);

		const first = await resolveProviderConfig(
			"openai-compatible",
			{ cacheTtlMs: 0, loadPrivateOnAuth: true },
			openAiCompatibleConfig("http://gateway.test:4000", "rerated-model"),
		);
		expect(
			budgetFromModelInfo(first?.knownModels?.["rerated-model"]).maxInputTokens,
		).toBe(64_000);

		limit = 16_000;
		clearPrivateModelsCatalogCache();
		const second = await resolveProviderConfig(
			"openai-compatible",
			{ cacheTtlMs: 0, loadPrivateOnAuth: true },
			openAiCompatibleConfig("http://gateway.test:4000", "rerated-model"),
		);
		expect(
			budgetFromModelInfo(second?.knownModels?.["rerated-model"])
				.maxInputTokens,
		).toBe(16_000);
	});
});
