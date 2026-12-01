import {
	type Llms,
	type ProviderConfig,
	resolveProviderMaxInputTokens,
} from "@cline/core";

export interface ModelContextLimitInput {
	providerId?: string;
	modelId: string;
	knownModels?: Record<string, Llms.ModelInfo>;
	/**
	 * Provider-wide input limit for the active provider:
	 * `ProviderSettings.contextWindow` lands here (as
	 * `ProviderConfig.maxInputTokens`) via `toProviderConfig`.
	 */
	configuredContextWindow?: number;
	/**
	 * Optional live provider-config snapshot (`CoreSessionConfig.providerConfig`).
	 * Consulted only when it describes the active provider, mirroring
	 * `resolveConnectionProviderConfig` and the runtime bootstrap.
	 */
	providerConfig?: Pick<
		ProviderConfig,
		"providerId" | "maxInputTokens" | "modelInfo"
	>;
}

/**
 * Keys to try when looking up a model in a catalog: the full id first (ids may
 * carry a provider prefix such as "anthropic/claude-sonnet-4-6"), then the
 * bare tail after the last "/".
 */
export function candidateModelIds(modelId: string): string[] {
	const tail = modelId.split("/").pop();
	return tail && tail !== modelId ? [modelId, tail] : [modelId];
}

export function lookupCatalogModel(
	modelId: string,
	knownModels?: Record<string, Llms.ModelInfo>,
): Llms.ModelInfo | undefined {
	if (!knownModels) return undefined;
	for (const key of candidateModelIds(modelId)) {
		const hit = knownModels[key];
		if (hit) return hit;
	}
	return undefined;
}

function asPositiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: undefined;
}

/**
 * Resolve the effective input-token limit for the active model.
 *
 * Delegates to the core's `resolveProviderMaxInputTokens` — the same
 * resolution the compaction pipeline and summarizer use — so UI surfaces can
 * never disagree with the runtime about a model's capacity:
 *
 * 1. A caller-configured limit (`ProviderSettings.contextWindow`, surfaced as
 *    `configuredContextWindow` or `providerConfig.maxInputTokens`) is
 *    authoritative for the selected model, matching the gateway's projection
 *    of configured limits onto the active model definition.
 * 2. Otherwise the catalog entry (`knownModels`, exact id then bare tail) is
 *    reduced through `resolveEffectiveMaxInputTokens`: an explicit
 *    `maxInputTokens` is capped by `contextWindow`, and a bare
 *    `contextWindow` keeps a 10% request-overhead margin.
 * 3. No known limit anywhere → `undefined`; callers must not invent capacity.
 */
export function resolveModelMaxInputTokens(
	input: ModelContextLimitInput,
): number | undefined {
	const snapshot =
		input.providerConfig &&
		(!input.providerConfig.providerId ||
			input.providerConfig.providerId === input.providerId)
			? input.providerConfig
			: undefined;
	// Invalid configured values (0, negative, NaN) are treated as absent so
	// modelInfo/catalog limits can still apply.
	const configured =
		asPositiveInteger(snapshot?.maxInputTokens) ??
		asPositiveInteger(input.configuredContextWindow);
	const base: ProviderConfig = {
		providerId: input.providerId ?? "",
		modelId: input.modelId,
		knownModels: input.knownModels,
		...(configured !== undefined ? { maxInputTokens: configured } : {}),
		...(snapshot?.modelInfo ? { modelInfo: snapshot.modelInfo } : {}),
	};
	const resolved = resolveProviderMaxInputTokens(base);
	if (resolved !== undefined) return resolved;
	const tail = input.modelId.split("/").pop();
	if (tail && tail !== input.modelId) {
		return resolveProviderMaxInputTokens({ ...base, modelId: tail });
	}
	return undefined;
}
