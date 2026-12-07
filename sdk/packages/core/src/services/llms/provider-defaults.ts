/** biome-ignore-all lint/style/noNonNullAssertion: static */

import * as Llms from "@cline/llms";
import {
	fetchModelIdsFromSource,
	resolveModelsSourceUrl,
} from "../providers/model-source";
import type {
	ModelCatalogConfig,
	ModelInfo,
	ProviderCapability,
	ProviderConfig,
} from "./provider-settings";

export interface BuiltInProviderManifest {
	id: string;
	baseUrl: string;
	modelsSourceUrl?: string;
	modelId: string;
	knownModels?: Record<string, ModelInfo>;
	capabilities?: Llms.CatalogProviderCapability[];
	env?: readonly string[];
	client: Llms.ProviderClient;
	protocol?: Llms.ProviderProtocol;
}

function cloneKnownModels(
	models: Record<string, ModelInfo>,
): Record<string, ModelInfo> {
	return Object.fromEntries(
		Object.entries(models).map(([id, info]) => [id, { ...info }]),
	) as Record<string, ModelInfo>;
}

function isOpenAICompatibleManifest(
	manifest: BuiltInProviderManifest,
): boolean {
	if (manifest.baseUrl.length === 0) {
		return false;
	}
	switch (manifest.client) {
		case "openai-compatible":
		case "openai":
		case "openai-r1":
		case "fetch":
			return true;
		default:
			return manifest.protocol === "openai-chat";
	}
}

const BUILTIN_PROVIDER_MANIFESTS: BuiltInProviderManifest[] = Object.values(
	Llms.MODEL_COLLECTIONS_BY_PROVIDER_ID,
).map((collection) => ({
	id: collection.provider.id,
	baseUrl: collection.provider.baseUrl ?? "",
	modelsSourceUrl: collection.provider.modelsSourceUrl,
	modelId: collection.provider.defaultModelId,
	knownModels: cloneKnownModels(collection.models),
	capabilities: collection.provider.capabilities
		? [...collection.provider.capabilities]
		: undefined,
	env: collection.provider.env ? [...collection.provider.env] : undefined,
	client: collection.provider.client,
	protocol: collection.provider.protocol,
}));

const BUILTIN_PROVIDER_MANIFESTS_BY_ID: Record<
	string,
	BuiltInProviderManifest
> = Object.fromEntries(
	BUILTIN_PROVIDER_MANIFESTS.map((manifest) => [manifest.id, manifest]),
);

function getBuiltInProviderManifest(
	providerId: string,
): BuiltInProviderManifest | undefined {
	return BUILTIN_PROVIDER_MANIFESTS_BY_ID[providerId];
}

function getOpenAICompatibleProviderManifests(): Record<
	string,
	BuiltInProviderManifest
> {
	return Object.fromEntries(
		Object.entries(BUILTIN_PROVIDER_MANIFESTS_BY_ID).filter(([, manifest]) =>
			isOpenAICompatibleManifest(manifest),
		),
	);
}

export interface ProviderDefaults {
	baseUrl?: string;
	modelId: string;
	knownModels?: Record<string, ModelInfo>;
	capabilities?: ProviderCapability[];
}

function toRuntimeCapabilities(
	capabilities: readonly Llms.CatalogProviderCapability[] = [],
): ProviderCapability[] | undefined {
	const next = capabilities.flatMap((capability) => {
		switch (capability) {
			case "reasoning":
			case "prompt-cache":
			case "tools":
			case "oauth":
				return [capability satisfies ProviderCapability];
			default:
				return [];
		}
	});
	return next.length > 0 ? next : undefined;
}

export const DEFAULT_MODELS_CATALOG_URL = "https://models.dev/api.json";
const DEFAULT_MODELS_CATALOG_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_PRIVATE_MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_PRIVATE_MODELS_REQUEST_TIMEOUT_MS = 5_000;

const MODELS_CATALOG_CACHE = new Map<
	string,
	{ expiresAt: number; data: Record<string, Record<string, ModelInfo>> }
>();
const MODELS_CATALOG_IN_FLIGHT = new Map<
	string,
	Promise<Record<string, Record<string, ModelInfo>>>
>();
const PRIVATE_MODELS_CACHE = new Map<
	string,
	{ expiresAt: number; data: Record<string, ModelInfo> }
>();
const PRIVATE_MODELS_IN_FLIGHT = new Map<
	string,
	Promise<Record<string, ModelInfo>>
>();

async function loadGeneratedProviderModels(): Promise<
	Record<string, Record<string, ModelInfo>>
> {
	return Llms.getGeneratedProviderModels();
}

/**
 * Marker written into `ModelInfo.metadata.limitsSource` when a limit value came
 * from the provider's own metadata endpoint rather than a bundled catalogue.
 */
const GATEWAY_LIMITS_SOURCE = "litellm-model-info";

/**
 * Overlay limits reported by the provider's own metadata endpoint onto a
 * catalogue entry.
 *
 * A gateway describes the deployment actually being called, so its figures
 * replace a bundled catalogue's — but only the fields it actually reported.
 * A gateway that omits `max_input_tokens` must not erase a catalogue value;
 * downstream `resolveContextBudget()` then sees `undefined` and falls back
 * explicitly instead of inheriting a wrong number. Capabilities are left
 * untouched: a gateway's flags describe its upstream, not the catalogue entry.
 */
function applyGatewayLimits(base: ModelInfo, reported: ModelInfo): ModelInfo {
	return {
		...base,
		...(reported.contextWindow !== undefined
			? { contextWindow: reported.contextWindow }
			: {}),
		...(reported.maxInputTokens !== undefined
			? { maxInputTokens: reported.maxInputTokens }
			: {}),
		...(reported.maxTokens !== undefined
			? { maxTokens: reported.maxTokens }
			: {}),
		metadata: {
			...base.metadata,
			...reported.metadata,
		},
	};
}

async function mergeKnownModels(
	providerId: string,
	defaultKnownModels: Record<string, ModelInfo> = {},
	liveModels: Record<string, ModelInfo> = {},
	privateModels: Record<string, ModelInfo> = {},
	publicModels: Record<string, ModelInfo> = {},
	userKnownModels: Record<string, ModelInfo> = {},
	registryModels: Record<string, ModelInfo> = {},
): Promise<Record<string, ModelInfo>> {
	if (providerId === "litellm") {
		// The gateway is the only source of truth for its own aliases: bundled
		// catalogues describe upstream models, not the names routed here.
		return Llms.sortModelsByReleaseDate(privateModels);
	}

	// Overlay endpoint-reported limits onto the shared catalogue so a
	// gateway-served model is budgeted against the limits of the deployment
	// being called, even when the same id also exists in a bundled catalogue.
	const withGatewayLimits = (models: Record<string, ModelInfo>) =>
		Object.fromEntries(
			Object.entries(models).map(([modelId, model]) => {
				const reported = privateModels[modelId];
				return [
					modelId,
					reported &&
					reported.metadata?.limitsSource === GATEWAY_LIMITS_SOURCE &&
					models[modelId]?.metadata?.limitsSource === undefined
						? applyGatewayLimits(model, reported)
						: model,
				];
			}),
		) as Record<string, ModelInfo>;

	const generatedProviderModels = await loadGeneratedProviderModels();
	const generatedKeys = Llms.resolveProviderModelCatalogKeys(providerId);
	const generated = Object.assign(
		{},
		...generatedKeys.map(
			(generatedKey) => generatedProviderModels[generatedKey] ?? {},
		),
	);
	// For providers with a registered public model source (Ollama, LM Studio),
	// the live response is the authoritative list of what the user has
	// actually installed. Skip the bundled catalog so the picker doesn't
	// show models that aren't downloaded — even when the live fetch fails or
	// returns nothing. Falling back to the bundled (cloud) catalog here would
	// auto-select a model the user never installed (e.g. Ollama silently
	// defaulting to a cloud nemotron model when the local server is down).
	const hasPublicModelSource = Boolean(
		Llms.MODEL_COLLECTIONS_BY_PROVIDER_ID[providerId]?.provider.modelsSourceUrl,
	);
	if (hasPublicModelSource) {
		return Llms.sortModelsByReleaseDate({
			...publicModels,
			...registryModels,
			...userKnownModels,
		});
	}
	if (providerId === "openai-codex") {
		return Llms.sortModelsByReleaseDate({
			...defaultKnownModels,
			...Llms.filterOpenAICodexModels(liveModels),
			...publicModels,
			...registryModels,
			...userKnownModels,
		});
	}
	if (providerId === "cline-pass" && Object.keys(liveModels).length > 0) {
		// Keep the catalog's intentional order (pass models first, free models
		// after) instead of re-sorting by release date: the first live model is
		// the fallback default when the bundled default id rotates out of the
		// live list, and it must stay a subscription model, not a free one.
		return {
			...liveModels,
			...registryModels,
			...userKnownModels,
		};
	}
	const knownModelsWithoutUserOverrides = withGatewayLimits(
		Llms.sortModelsByReleaseDate({
			...generated,
			...defaultKnownModels,
			...liveModels,
			...privateModels,
			...publicModels,
		}),
	);

	if (providerId === "cline") {
		// Cline recommendations can use Vercel-style ids while the broader
		// catalog includes OpenRouter aliases for the same models. Image-output
		// models are temporarily unavailable through Cline's inference backend,
		// so filter them only at the Cline catalog boundary. buildClineModels
		// applies the same restriction to the bundled catalog. User overrides are
		// also subject to this filter — the backend rejects image output
		// regardless of where the model was configured. Remove both filter call
		// sites together when the backend gains image-output support.
		return Llms.sortModelsByReleaseDate(
			Llms.filterImageOutputModels({
				...Llms.preferCanonicalModelIds(
					knownModelsWithoutUserOverrides,
					Llms.VERCEL_OPENROUTER_MODEL_ID_ALIAS_RULES,
				),
				...registryModels,
				...userKnownModels,
			}),
		);
	}

	return Llms.sortModelsByReleaseDate({
		...knownModelsWithoutUserOverrides,
		...registryModels,
		...userKnownModels,
	});
}

function resolveCatalogModels(
	providerId: string,
	modelsByProviderId: Record<string, Record<string, ModelInfo>>,
): Record<string, ModelInfo> {
	// Runtime provider ids do not always match catalog keys. For example,
	// Cline uses OpenRouter-backed catalog models, so live catalog lookups must
	// apply the same key mapping as generated catalog lookups.
	const catalogKeys = Llms.resolveProviderModelCatalogKeys(providerId);
	return Object.assign(
		{},
		...catalogKeys.map((catalogKey) => modelsByProviderId[catalogKey] ?? {}),
	);
}

function normalizeBaseUrl(baseUrl: string | undefined): string {
	const value = baseUrl?.trim();
	return value && value.length > 0 ? value : "";
}

function resolveAuthToken(
	config: Pick<ProviderConfig, "apiKey" | "accessToken">,
): string | undefined {
	const token = config.apiKey?.trim() || config.accessToken?.trim();
	return token && token.length > 0 ? token : undefined;
}

function fingerprint(value: string): string {
	let hash = 2166136261;
	for (let i = 0; i < value.length; i += 1) {
		hash ^= value.charCodeAt(i);
		hash +=
			(hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
	}
	return (hash >>> 0).toString(16);
}

function resolvePrivateCacheKey(
	providerId: string,
	config: ProviderConfig,
): string {
	return `${providerId}:${normalizeBaseUrl(config.baseUrl)}:${fingerprint(resolveAuthToken(config) ?? "")}`;
}

async function fetchWithTimeout(
	input: string,
	init: RequestInit,
	timeoutMs = DEFAULT_PRIVATE_MODELS_REQUEST_TIMEOUT_MS,
): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		return await fetch(input, {
			...init,
			signal: controller.signal,
		});
	} finally {
		clearTimeout(timer);
	}
}

function includeCapability(
	capabilities: NonNullable<ModelInfo["capabilities"]>,
	capability: NonNullable<ModelInfo["capabilities"]>[number],
	when: boolean,
): void {
	if (when && !capabilities.includes(capability)) {
		capabilities.push(capability);
	}
}

function buildModelFromPrivateSource(
	id: string,
	input: {
		name?: string;
		contextWindow?: number;
		maxInputTokens?: number;
		maxTokens?: number;
		supportsImages?: boolean;
		supportsPromptCache?: boolean;
		supportsReasoning?: boolean;
		releaseDate?: string;
	},
): ModelInfo {
	const capabilities: NonNullable<ModelInfo["capabilities"]> = [
		"streaming",
		"tools",
	];
	includeCapability(capabilities, "images", Boolean(input.supportsImages));
	includeCapability(
		capabilities,
		"prompt-cache",
		Boolean(input.supportsPromptCache),
	);
	includeCapability(
		capabilities,
		"reasoning",
		Boolean(input.supportsReasoning),
	);
	return {
		id,
		name: input.name ?? id,
		contextWindow: input.contextWindow,
		maxInputTokens: input.maxInputTokens,
		maxTokens: input.maxTokens,
		capabilities,
		releaseDate: input.releaseDate,
		status: "active",
	};
}

interface BasetenModelResponse {
	id?: string;
	object?: string;
	supported_features?: string[];
	context_length?: number;
	max_completion_tokens?: number;
}

async function fetchBasetenPrivateModels(
	_config: ProviderConfig,
	token: string,
): Promise<Record<string, ModelInfo>> {
	const response = await fetchWithTimeout(
		"https://inference.baseten.co/v1/models",
		{
			method: "GET",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
		},
	);
	if (!response.ok) {
		throw new Error(`Baseten model refresh failed: HTTP ${response.status}`);
	}

	const payload = (await response.json()) as { data?: BasetenModelResponse[] };
	const entries = payload?.data ?? [];
	const models: Record<string, ModelInfo> = {};
	for (const model of entries) {
		const id = model.id?.trim();
		if (!id) {
			continue;
		}
		if (
			id.includes("whisper") ||
			id.includes("tts") ||
			id.includes("embedding")
		) {
			continue;
		}
		const features = model.supported_features ?? [];
		models[id] = buildModelFromPrivateSource(id, {
			name: id,
			contextWindow: model.context_length,
			maxInputTokens: model.context_length,
			maxTokens: model.max_completion_tokens,
			supportsReasoning:
				features.includes("reasoning") || features.includes("reasoning_effort"),
			supportsImages: false,
		});
	}
	return models;
}

interface HicapModelResponse {
	id?: string;
}

interface PoolsideModelResponse {
	id?: string;
	name?: string;
	description?: string;
	context_length?: number;
	max_completion_tokens?: number;
	supported_features?: string[];
	supported_sampling_parameters?: string[];
	input_modalities?: string[];
	pricing?: {
		prompt?: number | string;
		completion?: number | string;
	};
}

function parseOptionalNumber(
	value: number | string | undefined,
): number | undefined {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : undefined;
	}
	if (typeof value === "string") {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

async function fetchHicapPrivateModels(
	_config: ProviderConfig,
	token: string,
): Promise<Record<string, ModelInfo>> {
	const response = await fetchWithTimeout(
		"https://api.hicap.ai/v2/openai/models",
		{
			method: "GET",
			headers: {
				"api-key": token,
			},
		},
	);
	if (!response.ok) {
		throw new Error(`Hicap model refresh failed: HTTP ${response.status}`);
	}

	const payload = (await response.json()) as { data?: HicapModelResponse[] };
	const entries = payload?.data ?? [];
	const models: Record<string, ModelInfo> = {};
	for (const model of entries) {
		const id = model.id?.trim();
		if (!id) {
			continue;
		}
		models[id] = buildModelFromPrivateSource(id, {
			name: id,
			maxInputTokens: 128_000,
			supportsImages: true,
			supportsPromptCache: true,
		});
	}
	return models;
}

async function fetchPoolsidePrivateModels(
	config: ProviderConfig,
	token: string,
): Promise<Record<string, ModelInfo>> {
	const baseUrl =
		normalizeBaseUrl(config.baseUrl) || "https://inference.poolside.ai/v1";
	const endpoint = `${baseUrl.replace(/\/+$/, "")}/models`;
	const response = await fetchWithTimeout(endpoint, {
		method: "GET",
		headers: {
			Authorization: `Bearer ${token}`,
			accept: "application/json",
		},
	});
	if (!response.ok) {
		throw new Error(`Poolside model refresh failed: HTTP ${response.status}`);
	}

	const payload = (await response.json()) as { data?: PoolsideModelResponse[] };
	const entries = payload?.data ?? [];
	const models: Record<string, ModelInfo> = {};
	for (const model of entries) {
		const id = model.id?.trim();
		if (!id) {
			continue;
		}

		const supportedFeatures = model.supported_features ?? [];
		const supportedSamplingParameters =
			model.supported_sampling_parameters ?? [];
		const inputModalities = model.input_modalities ?? [];
		const capabilities: NonNullable<ModelInfo["capabilities"]> = ["streaming"];
		includeCapability(
			capabilities,
			"tools",
			supportedFeatures.includes("tools"),
		);
		includeCapability(
			capabilities,
			"reasoning",
			supportedFeatures.includes("reasoning"),
		);
		includeCapability(
			capabilities,
			"temperature",
			supportedSamplingParameters.includes("temperature"),
		);
		includeCapability(
			capabilities,
			"images",
			inputModalities.includes("image"),
		);

		const pricing = {
			input: parseOptionalNumber(model.pricing?.prompt),
			output: parseOptionalNumber(model.pricing?.completion),
		};
		models[id] = {
			id,
			name: model.name ?? id,
			description: model.description,
			contextWindow: model.context_length,
			maxInputTokens: model.context_length,
			maxTokens: model.max_completion_tokens,
			capabilities,
			pricing:
				pricing.input !== undefined || pricing.output !== undefined
					? pricing
					: undefined,
			status: "active",
		};
	}
	return models;
}

interface LiteLlmModelInfoResponse {
	model_name?: string;
	litellm_params?: {
		model?: string;
	};
	model_info?: {
		max_output_tokens?: number;
		max_tokens?: number;
		max_input_tokens?: number;
		context_window?: number;
		supports_vision?: boolean;
		supports_prompt_caching?: boolean;
		supports_reasoning?: boolean;
	};
}

function normalizeLiteLlmBaseUrl(baseUrl: string | undefined): string {
	const normalized = normalizeBaseUrl(baseUrl).replace(/\/+$/, "");
	if (!normalized) {
		return "http://localhost:4000";
	}
	return normalized.endsWith("/v1") ? normalized.slice(0, -3) : normalized;
}

/**
 * Limits interpreted from a `/model/info` entry.
 *
 * `max_input_tokens` is unambiguous. `max_tokens` is not: depending on the
 * upstream model it means either "input budget" or "output budget", and
 * treating an output figure as an input window would size compaction against
 * a number that never described the prompt. It is therefore only used as the
 * input budget when no output figure is present, and the ambiguity is recorded
 * so callers can tell a verified limit from an interpretation.
 */
interface InterpretedModelLimits {
	maxInputTokens?: number;
	maxTokens?: number;
	/** Total window the endpoint reported, when it reported one. */
	contextWindow?: number;
	/**
	 * How the input budget was derived. Only `explicit-input` is a verified
	 * input limit; `derived-total` means the endpoint reported a combined total
	 * and the prompt budget was inferred from it.
	 */
	inputSource?: "explicit-input" | "derived-total" | "ambiguous-max-tokens";
	/** Endpoint-reported values, retained for diagnostics. */
	reported?: {
		maxInputTokens?: number;
		maxOutputTokens?: number;
		maxTokens?: number;
		contextWindow?: number;
	};
}

function readPositiveCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: undefined;
}

function interpretModelLimits(
	info: LiteLlmModelInfoResponse["model_info"],
): InterpretedModelLimits {
	const maxInputTokens = readPositiveCount(info?.max_input_tokens);
	// An explicit output figure makes `max_tokens` redundant, never an input
	// budget: gateways commonly set it to the output cap.
	const maxOutputTokens = readPositiveCount(info?.max_output_tokens);
	const totalTokens = readPositiveCount(info?.max_tokens);
	const contextWindow = readPositiveCount(info?.context_window);

	const reported: InterpretedModelLimits["reported"] = {
		maxInputTokens,
		maxOutputTokens,
		maxTokens: totalTokens,
		contextWindow,
	};

	const maxTokens = maxOutputTokens ?? totalTokens;
	if (maxInputTokens !== undefined) {
		return {
			maxInputTokens,
			maxTokens,
			contextWindow,
			inputSource: "explicit-input",
			reported,
		};
	}
	if (contextWindow !== undefined) {
		// A combined window is not a prompt budget; `resolveContextBudget()`
		// derives the prompt share because the window still includes output.
		return {
			maxInputTokens: contextWindow,
			maxTokens,
			contextWindow,
			inputSource: "derived-total",
			reported,
		};
	}
	if (totalTokens !== undefined && maxOutputTokens === undefined) {
		// The only figure available. Use it as the input budget so the session
		// is still protected, but flag it: this may have been an output cap.
		return {
			maxInputTokens: totalTokens,
			maxTokens: undefined,
			inputSource: "ambiguous-max-tokens",
			reported,
		};
	}
	return { maxTokens, reported };
}

function buildLiteLlmModelInfoUrls(baseUrl: string): string[] {
	return [`${baseUrl}/v1/model/info`, `${baseUrl}/model/info`];
}

async function describeLiteLlmHttpFailure(response: Response): Promise<string> {
	const body = (await response.text().catch(() => ""))
		.replace(/\s+/g, " ")
		.trim();
	const bodyLimit = 500;
	const bodyText = body
		? `: ${body.slice(0, bodyLimit)}${body.length > bodyLimit ? "..." : ""}`
		: "";
	return `HTTP ${response.status}${bodyText}`;
}

/**
 * Whether a decoded `/model/info` payload is the LiteLLM shape.
 *
 * Detection is by response structure, not by provider id: a LiteLLM-style
 * endpoint answers with `{ data: [{ model_name, litellm_params, model_info }] }`.
 * An unrelated OpenAI-compatible server answering `{ data: [{ id }] }` (the
 * `/v1/models` shape) fails this check and is left untouched. Only the LiteLLM
 * envelope keys count as evidence — `id`/`object` describe the models-list
 * shape, so a non-LiteLLM gateway cannot opt itself in by accident.
 */
function isLiteLlmModelInfoPayload(
	payload: unknown,
): payload is { data: LiteLlmModelInfoResponse[] } {
	if (!payload || typeof payload !== "object") {
		return false;
	}
	const data = (payload as { data?: unknown }).data;
	if (!Array.isArray(data)) {
		return false;
	}
	// An empty list is ambiguous (every gateway can answer one), so require at
	// least one entry carrying LiteLLM-only metadata keys.
	return data.some(
		(entry) =>
			entry !== null &&
			typeof entry === "object" &&
			("litellm_params" in entry || "model_info" in entry),
	);
}

/**
 * Candidate ids a configured `modelId` may match for one `/model/info` entry.
 *
 * A gateway entry carries up to four identifiers, and users configure any of
 * them: the alias (`model_name`, what the gateway routes on), the public name
 * shown in the UI, and the underlying upstream id (`litellm_params.model`,
 * e.g. `openai/gpt-4o`). All are registered so the configured model resolves
 * to its metadata regardless of which spelling the user picked.
 */
function collectLiteLlmModelIds(model: LiteLlmModelInfoResponse): string[] {
	const alias = model.model_name?.trim();
	const upstream = model.litellm_params?.model?.trim();
	const ids = new Set<string>();
	if (alias) ids.add(alias);
	if (upstream) {
		ids.add(upstream);
		// `provider/model` upstreams are commonly configured without the
		// provider prefix; register the bare tail too.
		const slash = upstream.indexOf("/");
		if (slash > 0 && slash < upstream.length - 1) {
			ids.add(upstream.slice(slash + 1));
		}
	}
	return [...ids];
}

/**
 * Convert decoded `/model/info` entries into `ModelInfo` records keyed by every
 * id a user could configure. Returns an empty record when nothing usable is
 * present, so callers can treat "no metadata" and "no response" identically.
 */
function convertLiteLlmModels(
	entries: LiteLlmModelInfoResponse[],
): Record<string, ModelInfo> {
	const models: Record<string, ModelInfo> = {};
	for (const entry of entries) {
		const ids = collectLiteLlmModelIds(entry);
		if (ids.length === 0) {
			continue;
		}
		const info = entry.model_info;
		const limits = interpretModelLimits(info);
		const alias = entry.model_name?.trim();
		for (const id of ids) {
			const converted = buildModelFromPrivateSource(id, {
				// The alias carries the gateway's display name; upstream ids
				// (and their bare tails) are their own names.
				name: id === alias ? alias : id,
				contextWindow: limits.contextWindow,
				maxTokens: limits.maxTokens,
				maxInputTokens: limits.maxInputTokens,
				supportsImages: info?.supports_vision,
				supportsPromptCache: info?.supports_prompt_caching,
				supportsReasoning: info?.supports_reasoning,
			});
			converted.metadata = {
				...converted.metadata,
				// Provenance: these limits came from the gateway, and
				// `inputSource` records whether the prompt budget was a verified
				// input limit or an interpretation that must not be reported as
				// verified.
				limitsSource: "litellm-model-info",
				limitsInputSource: limits.inputSource ?? "none",
				limitsReported: limits.reported,
			};
			models[id] = converted;
		}
	}
	return models;
}

async function fetchLiteLlmPrivateModels(
	config: ProviderConfig,
	token: string,
): Promise<Record<string, ModelInfo>> {
	const baseUrl = normalizeLiteLlmBaseUrl(config.baseUrl);
	const failures: string[] = [];
	const authHeaders = [
		["x-litellm-api-key", { "x-litellm-api-key": token }],
		["Authorization", { Authorization: `Bearer ${token}` }],
	] as const;

	for (const endpoint of buildLiteLlmModelInfoUrls(baseUrl)) {
		for (const [authLabel, authHeader] of authHeaders) {
			try {
				const response = await fetchWithTimeout(endpoint, {
					method: "GET",
					headers: {
						accept: "application/json",
						...authHeader,
					},
				});

				if (response.ok) {
					const payload: unknown = await response.json();
					if (!isLiteLlmModelInfoPayload(payload)) {
						// Right status, wrong shape: not a LiteLLM gateway.
						// Record and keep trying the remaining candidates.
						failures.push(
							`${new URL(endpoint).pathname} (${authLabel}): unexpected response shape`,
						);
						continue;
					}
					return convertLiteLlmModels(payload.data);
				}

				failures.push(
					`${new URL(endpoint).pathname} (${authLabel}): ${await describeLiteLlmHttpFailure(response)}`,
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				failures.push(
					`${new URL(endpoint).pathname} (${authLabel}): ${message}`,
				);
			}
		}
	}

	throw new Error(
		`LiteLLM model refresh failed. Attempts: ${failures.join("; ")}`,
	);
}

type PrivateProviderModelFetcher = (
	config: ProviderConfig,
	token: string,
) => Promise<Record<string, ModelInfo>>;

/**
 * Capability a provider manifest declares when its model metadata lives on the
 * customer's own host. Added to the shared capability enum so manifests can
 * declare it declaratively; it is informational for hosts that do not probe.
 */
const ENDPOINT_MODEL_METADATA_CAPABILITY: Llms.CatalogProviderCapability =
	"endpoint-model-metadata";

/**
 * Endpoints that expose richer model metadata than the `/v1/models` id list.
 * A descriptor is *eligibility*, not identity: it says "a provider declaring
 * this capability may answer on these paths", and every response is still
 * validated by shape before anything is trusted.
 *
 * The opt-in is deliberate. LiteLLM's `/model/info` sits behind the same API
 * key as inference, so blanket-probing every OpenAI-compatible provider would
 * send credentialed metadata requests to unrelated shared services
 * (OpenRouter, Requesty) on every start. Providers with their own dedicated
 * endpoints opt in directly; the generic OpenAI-compatible provider opts in
 * through its model entry, so a self-hosted LiteLLM behind
 * `openai-compatible` gets metadata without naming the gateway here.
 */
interface PrivateModelEndpoint {
	/** Owner provider id, when the endpoint belongs to a single named provider. */
	providerId?: string;
	/** Manifest capability that opts a provider into this probe. */
	capability?: string;
	fetch: PrivateProviderModelFetcher;
}

const PRIVATE_MODEL_ENDPOINTS: readonly PrivateModelEndpoint[] = [
	{ providerId: "baseten", fetch: fetchBasetenPrivateModels },
	{ providerId: "hicap", fetch: fetchHicapPrivateModels },
	{ providerId: "poolside", fetch: fetchPoolsidePrivateModels },
	{ providerId: "litellm", fetch: fetchLiteLlmPrivateModels },
	{
		// Self-hosted gateways (LiteLLM, or anything else serving the same
		// response shape) reached through the generic OpenAI-compatible slot.
		capability: ENDPOINT_MODEL_METADATA_CAPABILITY,
		fetch: fetchLiteLlmPrivateModels,
	},
];

function resolvePrivateModelEndpoint(
	providerId: string,
): PrivateModelEndpoint | undefined {
	const manifest = getBuiltInProviderManifest(providerId);
	const capabilities = manifest?.capabilities ?? [];
	return PRIVATE_MODEL_ENDPOINTS.find(
		(endpoint) =>
			endpoint.providerId === providerId ||
			(endpoint.capability !== undefined &&
				capabilities.includes(
					endpoint.capability as Llms.CatalogProviderCapability,
				)),
	);
}

/**
 * Whether a provider's model catalog comes from the customer's configured
 * endpoint rather than a shared public catalog.
 *
 * Keep this derived from the endpoint registry so host consumers cannot drift
 * from the providers whose live metadata is endpoint-specific.
 */
export function isPrivateModelCatalogProvider(providerId: string): boolean {
	return resolvePrivateModelEndpoint(providerId) !== undefined;
}

const PUBLIC_MODELS_CACHE = new Map<
	string,
	{ data: Record<string, ModelInfo>; expiresAt: number }
>();
const PUBLIC_MODELS_IN_FLIGHT = new Map<
	string,
	Promise<Record<string, ModelInfo>>
>();

function resolvePublicCacheKey(
	providerId: string,
	config: ProviderConfig,
): string {
	return `${resolvePrivateCacheKey(providerId, config)}:${fingerprint(JSON.stringify(config.headers ?? {}))}`;
}

async function getPublicProviderModels(
	providerId: string,
	modelCatalog: ModelCatalogConfig | undefined,
	config: ProviderConfig,
): Promise<Record<string, ModelInfo>> {
	const collection = Llms.MODEL_COLLECTIONS_BY_PROVIDER_ID[providerId];
	const sourceUrl = resolveModelsSourceUrl(
		config.baseUrl,
		collection?.provider.baseUrl,
		collection?.provider.modelsSourceUrl,
	);
	if (!sourceUrl) {
		return {};
	}
	const cacheTtlMs =
		modelCatalog?.cacheTtlMs ?? DEFAULT_PRIVATE_MODELS_CACHE_TTL_MS;
	const cacheKey = `${resolvePublicCacheKey(providerId, config)}:${sourceUrl}`;
	const now = Date.now();

	const cached = PUBLIC_MODELS_CACHE.get(cacheKey);
	if (cached && cached.expiresAt > now) {
		return cached.data;
	}

	const inFlight = PUBLIC_MODELS_IN_FLIGHT.get(cacheKey);
	if (inFlight) {
		return inFlight;
	}

	const request = fetchModelIdsFromSource(sourceUrl, providerId, {
		baseUrl: config.baseUrl ?? collection?.provider.baseUrl,
		apiKey: resolveAuthToken(config),
		headers: config.headers,
	})
		.then((modelIds) => {
			const data = Object.fromEntries(
				modelIds.map((id) => [
					id,
					buildModelFromPrivateSource(id, { name: id }),
				]),
			);
			PUBLIC_MODELS_CACHE.set(cacheKey, {
				data,
				expiresAt: now + cacheTtlMs,
			});
			return data;
		})
		.finally(() => {
			PUBLIC_MODELS_IN_FLIGHT.delete(cacheKey);
		});

	PUBLIC_MODELS_IN_FLIGHT.set(cacheKey, request);
	return request;
}

export function clearPublicModelsCatalogCache(): void {
	PUBLIC_MODELS_CACHE.clear();
	PUBLIC_MODELS_IN_FLIGHT.clear();
}

async function fetchPrivateProviderModels(
	providerId: string,
	config: ProviderConfig,
): Promise<Record<string, ModelInfo>> {
	const token = resolveAuthToken(config);
	if (!token) {
		return {};
	}

	const endpoint = resolvePrivateModelEndpoint(providerId);
	if (!endpoint) {
		return {};
	}
	return endpoint.fetch(config, token);
}

function shouldLoadPrivateModels(
	providerId: string,
	modelCatalog: ModelCatalogConfig | undefined,
	config: ProviderConfig | undefined,
): boolean {
	if (!config) {
		return false;
	}
	if (!resolvePrivateModelEndpoint(providerId)) {
		return false;
	}
	// Metadata is a convenience, never a precondition: without a configured
	// base URL there is nowhere to ask, and guessing a default host would let a
	// probe of the wrong gateway stand in for this provider's limits.
	if (!config.baseUrl?.trim()) {
		return false;
	}
	if (modelCatalog?.loadPrivateOnAuth === false) {
		return false;
	}
	return Boolean(resolveAuthToken(config));
}

async function getPrivateProviderModels(
	providerId: string,
	modelCatalog: ModelCatalogConfig | undefined,
	config: ProviderConfig,
): Promise<Record<string, ModelInfo>> {
	const cacheTtlMs =
		modelCatalog?.cacheTtlMs ?? DEFAULT_PRIVATE_MODELS_CACHE_TTL_MS;
	const cacheKey = resolvePrivateCacheKey(providerId, config);
	const now = Date.now();

	const cached = PRIVATE_MODELS_CACHE.get(cacheKey);
	if (cached && cached.expiresAt > now) {
		return cached.data;
	}

	const inFlight = PRIVATE_MODELS_IN_FLIGHT.get(cacheKey);
	if (inFlight) {
		return inFlight;
	}

	const request = fetchPrivateProviderModels(providerId, config)
		.then((data) => {
			PRIVATE_MODELS_CACHE.set(cacheKey, {
				data,
				expiresAt: now + cacheTtlMs,
			});
			return data;
		})
		.finally(() => {
			PRIVATE_MODELS_IN_FLIGHT.delete(cacheKey);
		});

	PRIVATE_MODELS_IN_FLIGHT.set(cacheKey, request);
	return request;
}

async function fetchLiveModelsCatalog(
	url: string,
	includeClineCloudModels: boolean,
): Promise<Record<string, Record<string, ModelInfo>>> {
	// Bound both catalog sources, including response-body reads, while keeping
	// any cancellation supplied by the source fetcher.
	const fetchWithTimeout = Object.assign(
		(...args: Parameters<typeof fetch>) => {
			const [input, init] = args;
			const timeout = AbortSignal.timeout(
				DEFAULT_PRIVATE_MODELS_REQUEST_TIMEOUT_MS,
			);
			const signal = init?.signal
				? AbortSignal.any([init.signal, timeout])
				: timeout;
			return globalThis.fetch(input, { ...init, signal });
		},
		globalThis.fetch,
	);
	return Llms.fetchLiveProviderModels(url, fetchWithTimeout, {
		includeClineCloudModels,
	});
}

export async function getLiveModelsCatalog(
	options: Pick<
		ModelCatalogConfig,
		"url" | "cacheTtlMs" | "includeClineCloudModels"
	> = {},
): Promise<Record<string, Record<string, ModelInfo>>> {
	const url = options.url ?? DEFAULT_MODELS_CATALOG_URL;
	const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_MODELS_CATALOG_CACHE_TTL_MS;
	const includeClineCloudModels = options.includeClineCloudModels === true;
	const cacheKey = `${url}\0cloud=${includeClineCloudModels}`;
	const now = Date.now();

	const cached = MODELS_CATALOG_CACHE.get(cacheKey);
	if (cached && cached.expiresAt > now) {
		return cached.data;
	}

	const inFlight = MODELS_CATALOG_IN_FLIGHT.get(cacheKey);
	if (inFlight) {
		return inFlight;
	}

	const request = fetchLiveModelsCatalog(url, includeClineCloudModels)
		.then((data) => {
			MODELS_CATALOG_CACHE.set(cacheKey, {
				data,
				expiresAt: now + cacheTtlMs,
			});
			return data;
		})
		.finally(() => {
			MODELS_CATALOG_IN_FLIGHT.delete(cacheKey);
		});

	MODELS_CATALOG_IN_FLIGHT.set(cacheKey, request);
	return request;
}

export function clearLiveModelsCatalogCache(url?: string): void {
	if (url) {
		for (const includeClineCloudModels of [false, true]) {
			const cacheKey = `${url}\0cloud=${includeClineCloudModels}`;
			MODELS_CATALOG_CACHE.delete(cacheKey);
			MODELS_CATALOG_IN_FLIGHT.delete(cacheKey);
		}
		return;
	}

	MODELS_CATALOG_CACHE.clear();
	MODELS_CATALOG_IN_FLIGHT.clear();
}

export function clearPrivateModelsCatalogCache(): void {
	PRIVATE_MODELS_CACHE.clear();
	PRIVATE_MODELS_IN_FLIGHT.clear();
}

function toRuntimeProviderDefaults(
	manifests: ReturnType<typeof getOpenAICompatibleProviderManifests>,
): Record<string, ProviderDefaults> {
	return Object.fromEntries(
		Object.entries(manifests).map(([providerId, manifest]) => [
			providerId,
			{
				baseUrl: manifest.baseUrl,
				modelId: manifest.modelId,
				capabilities: toRuntimeCapabilities(manifest.capabilities),
			},
		]),
	);
}

export const OPENAI_COMPATIBLE_PROVIDERS: Record<string, ProviderDefaults> =
	toRuntimeProviderDefaults(getOpenAICompatibleProviderManifests());

export function getProviderConfig(
	providerId: string,
): ProviderDefaults | undefined {
	const manifest = getBuiltInProviderManifest(providerId);
	if (!manifest) {
		return undefined;
	}

	return {
		baseUrl: manifest.baseUrl || undefined,
		modelId: manifest.modelId,
		knownModels: manifest.knownModels,
		capabilities: toRuntimeCapabilities(manifest.capabilities),
	};
}

export async function resolveProviderConfig(
	providerId: string,
	modelCatalog?: ModelCatalogConfig,
	config?: ProviderConfig,
): Promise<ProviderDefaults | undefined> {
	const defaults = getProviderConfig(providerId);
	if (!defaults) {
		return undefined;
	}

	try {
		const liveCatalog = modelCatalog?.loadLatestOnInit
			? await getLiveModelsCatalog(modelCatalog)
			: undefined;
		const liveModels = liveCatalog
			? resolveCatalogModels(providerId, liveCatalog)
			: {};
		// Model metadata is an enhancement, never a precondition. A gateway that
		// is unreachable, slow, or answers with the wrong shape must leave the
		// bundled/generated/registry catalog intact rather than failing the
		// whole resolution — otherwise a broken metadata endpoint would make a
		// working model disappear. `failOnError` still surfaces the failure to
		// callers that explicitly want it (the model picker's refresh).
		const privateModels =
			config && shouldLoadPrivateModels(providerId, modelCatalog, config)
				? await getPrivateProviderModels(
						providerId,
						modelCatalog,
						config,
					).catch((error: unknown) => {
						if (modelCatalog?.failOnError) throw error;
						return {};
					})
				: {};
		// Live model sources (optionally authenticated) run whenever `modelsSourceUrl` is
		// registered for the provider — even if the caller didn't pass a
		// `config`. Falls back to the spec's default base URL so a fresh install
		// still hits the default local model endpoint. Unless the caller opted
		// into `failOnError`, failures are swallowed below so an unreachable
		// server just leaves the picker on the bundled catalog.
		const hasPublicModelSource = Boolean(
			Llms.MODEL_COLLECTIONS_BY_PROVIDER_ID[providerId]?.provider
				.modelsSourceUrl,
		);
		const publicConfig: ProviderConfig | undefined = hasPublicModelSource
			? (config ?? {
					providerId: providerId as ProviderConfig["providerId"],
					modelId: defaults.modelId,
					baseUrl: defaults.baseUrl,
				})
			: config;
		const publicModels = publicConfig
			? await getPublicProviderModels(
					providerId,
					modelCatalog,
					publicConfig,
				).catch((error: unknown) => {
					if (modelCatalog?.failOnError) throw error;
					return {};
				})
			: {};
		const registryModels = await Llms.getModelOverridesForProvider(providerId);
		const knownModels = await mergeKnownModels(
			providerId,
			defaults.knownModels,
			liveModels,
			privateModels,
			publicModels,
			config?.knownModels,
			registryModels,
		);

		return {
			...defaults,
			knownModels,
		};
	} catch (error) {
		if (modelCatalog?.failOnError) {
			throw error;
		}
		if (providerId === "litellm") {
			return {
				...defaults,
				knownModels: {},
			};
		}
		return defaults;
	}
}
