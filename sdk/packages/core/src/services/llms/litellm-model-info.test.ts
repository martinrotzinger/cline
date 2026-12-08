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
import { resolveProviderMaxInputTokens } from "../../extensions/context/compaction-shared";
import {
	BUDGET_FALLBACK_MAX_INPUT_TOKENS,
	BUDGET_TRIGGER_RATIO,
	resolveContextBudget,
} from "../../extensions/context/context-budget";
import { resolveKnownModelsFromConfig } from "../llms/handler-factory";
import {
	clearLiveModelsCatalogCache,
	clearPrivateModelsCatalogCache,
	isPrivateModelCatalogProvider,
	resolveProviderConfig,
} from "./provider-defaults";

import type { ModelInfo } from "./provider-settings";
import type { ProviderConfig } from "../../types/provider-settings";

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

/**
 * M7.2: the metadata life cycle for a dynamically named gateway alias — the
 * shape that produced the `general` / 180000 case. A gateway that announces a
 * limit only later must move the session from the conservative fallback to the
 * verified budget, and a *new* session must pick the announced value up.
 */
describe("M7.2: a gateway alias that gains a limit later", () => {
	const config = (token: string | undefined) =>
		({
			providerId: "openai-compatible" as const,
			modelId: "general",
			baseUrl: "http://alias.gateway.test:4000/v1",
			...(token ? { apiKey: token } : {}),
		}) as ProviderConfig;

	/** Serve the given `/model/info` entries for every subsequent probe. */
	function serve(entries: unknown[]) {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(jsonResponse({ data: entries })),
		);
	}

	const noLimits = [
		{ model_name: "general", litellm_params: { model: "openai/general" } },
	];
	const withLimit = [
		{
			model_name: "general",
			litellm_params: { model: "openai/general" },
			model_info: { max_input_tokens: 180_000 },
		},
	];

	it("falls back conservatively while the gateway announces no limit", async () => {
		serve(noLimits);
		const info = (
			await resolveOpenAiCompatible(
				"http://alias.gateway.test:4000/v1",
				"general",
			)
		)?.general;

		const budget = budgetFromModelInfo(info);
		expect(budget.conservative).toBe(true);
		expect(budget.maxInputTokens).toBe(BUDGET_FALLBACK_MAX_INPUT_TOKENS);
		expect(budget.details.warnings.join(" ")).toMatch(
			/No source reported an input limit/i,
		);
	});

	it("uses the announced 180000 for a new session and triggers at 0.9", async () => {
		serve(withLimit);
		const info = (
			await resolveOpenAiCompatible(
				"http://alias.gateway.test:4000/v1",
				"general",
			)
		)?.general;

		expect(info?.maxInputTokens).toBe(180_000);
		expect(info?.metadata?.limitsSource).toBe("litellm-model-info");
		expect(info?.metadata?.limitsInputSource).toBe("explicit-input");

		const budget = budgetFromModelInfo(info);
		expect(budget.conservative).toBe(false);
		expect(budget.source).toBe("provider-runtime");
		expect(budget.maxInputTokens).toBe(180_000);
		// The established 90% policy, unchanged by M7.2.
		expect(budget.effectiveTriggerTokens).toBe(162_000);
	});

	it("picks up a limit announced while the session is running", async () => {
		// First read: the gateway knows nothing yet.
		serve(noLimits);
		const before = await resolveOpenAiCompatible(
			"http://alias.gateway.test:4000/v1",
			"general",
		);
		expect(budgetFromModelInfo(before?.general).conservative).toBe(true);

		// The operator edits the gateway config; the running gateway now
		// reports the limit. With a zero TTL every resolution re-probes, so the
		// next turn's `model.info` carries the new budget — no restart needed.
		serve(withLimit);
		const after = await resolveOpenAiCompatible(
			"http://alias.gateway.test:4000/v1",
			"general",
		);
		expect(after?.general?.maxInputTokens).toBe(180_000);
		expect(budgetFromModelInfo(after?.general).effectiveTriggerTokens).toBe(
			162_000,
		);
	});

	it("keeps a stale reading for the TTL window by default", async () => {
		// The production default is a 5 minute TTL (the metadata reader's
		// `DEFAULT_PRIVATE_MODELS_CACHE_TTL_MS`). A gateway edit is therefore
		// visible to a new session immediately only if the TTL has elapsed;
		// this is the deliberate stability/correctness trade-off behind the
		// "restart the session" guidance.
		serve(noLimits);
		const resolved = await resolveProviderConfig(
			"openai-compatible",
			undefined,
			config("gateway-key"),
		);
		expect(
			budgetFromModelInfo(resolved?.knownModels?.general).conservative,
		).toBe(true);

		serve(withLimit);
		const stillCached = await resolveProviderConfig(
			"openai-compatible",
			undefined,
			config("gateway-key"),
		);
		expect(stillCached?.knownModels?.general?.maxInputTokens).toBeUndefined();

		clearPrivateModelsCatalogCache();
		const refreshed = await resolveProviderConfig(
			"openai-compatible",
			undefined,
			config("gateway-key"),
		);
		expect(refreshed?.knownModels?.general?.maxInputTokens).toBe(180_000);
	});

	it("requires a credential: without one the gateway is never asked", async () => {
		// Metadata is a convenience, not a precondition — but an unauthenticated
		// gateway cannot describe itself, and the budget must say so instead of
		// silently assuming the generic default is measured.
		serve(withLimit);
		clearPrivateModelsCatalogCache();
		const resolved = await resolveProviderConfig(
			"openai-compatible",
			{ cacheTtlMs: 0, loadPrivateOnAuth: true },
			config(undefined),
		);
		expect(resolved?.knownModels?.general).toBeUndefined();

		const budget = budgetFromModelInfo(resolved?.knownModels?.general);
		expect(budget.conservative).toBe(true);
		expect(budget.maxInputTokens).toBe(BUDGET_FALLBACK_MAX_INPUT_TOKENS);
	});

	it("keeps a gateway-served alias authoritative over a bundled catalog entry", async () => {
		// `general` is not a bundled id, but a colliding one must not let an
		// optimistic catalogue window re-open a limit the gateway already set.
		serve(withLimit);
		const models = await resolveOpenAiCompatible(
			"http://alias.gateway.test:4000/v1",
			"general",
		);
		expect(models?.general?.maxInputTokens).toBe(180_000);
		expect(models?.general?.contextWindow).toBeUndefined();
		// With no competing window, the prompt budget stays exactly what the
		// gateway reported — not 0.9 of it, and not the catalog's value.
		expect(budgetFromModelInfo(models?.general).maxInputTokens).toBe(180_000);
	});
});

/**
 * M7.2: what wins when the user has an explicit context window configured AND
 * the gateway reports a limit. This is the one place a persisted setting can
 * override live metadata, so it must be explicit rather than incidental.
 */
describe("M7.2: configured limit vs. gateway metadata", () => {
	/**
	 * Resolve a model exactly as the runtime does, then reduce it to the prompt
	 * budget with the same function the compaction pipeline uses. Passing a
	 * configured window models `ProviderSettings.contextWindow` arriving through
	 * `ProviderConfig.maxInputTokens` (the providers.json path).
	 */
	function budgetWithConfiguredWindow(configured?: number) {
		const modelId = "general";
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(
				jsonResponse({
					data: [
						{
							model_name: modelId,
							litellm_params: { model: "openai/general" },
							model_info: { max_input_tokens: 180_000 },
						},
					],
				}),
			),
		);
		const knownModels = {
			[modelId]: {
				id: modelId,
				maxInputTokens: 180_000,
				metadata: { limitsSource: "litellm-model-info" },
			},
		};
		const providerConfig = {
			providerId: "openai-compatible",
			modelId,
			knownModels,
			...(configured !== undefined ? { maxInputTokens: configured } : {}),
		} as ProviderConfig;
		// The runtime budget input is `model.info` (see the compaction turn).
		const info = resolveKnownModelsFromConfig({
			providerId: "openai-compatible",
			modelId,
			providerConfig,
			knownModels,
		} as never)?.[modelId];
		return {
			info,
			budget: budgetFromModelInfo(info),
			maxInputTokens: resolveProviderMaxInputTokens(providerConfig),
		};
	}

	it("uses the gateway's 180000 when nothing is configured", () => {
		const { maxInputTokens, budget } = budgetWithConfiguredWindow();
		expect(maxInputTokens).toBe(180_000);
		expect(budget.maxInputTokens).toBe(180_000);
	});

	it("lets an explicit configured window win over the gateway", () => {
		// Documented precedence: a caller-configured limit is authoritative for
		// the selected model (it is projected onto the model definition the
		// gateway sees). 96000 is a deliberate under-estimate the user chose.
		const { maxInputTokens, info } = budgetWithConfiguredWindow(96_000);
		expect(maxInputTokens).toBe(96_000);
		expect(info?.maxInputTokens).toBe(96_000);
	});

	it("ignores a configured value that is not a positive integer", () => {
		const { maxInputTokens } = budgetWithConfiguredWindow(0);
		// 0 is treated as absent, so the gateway's verified value still applies.
		expect(maxInputTokens).toBe(180_000);
	});
});
