import {
	createContextCompactionPrepareTurn,
	createSessionCompactionState,
	type ProviderConfig,
	type ProviderSettings,
	type ProviderSettingsManager,
	type ReasoningSettings,
	type SessionCompactionState,
	toProviderConfig,
} from "@cline/core";
import type { MessageWithMetadata } from "@cline/shared";
import {
	lookupCatalogModel,
	resolveModelMaxInputTokens,
} from "../../utils/model-info";
import type { Config } from "../../utils/types";

const FALLBACK_MANUAL_COMPACTION_MAX_INPUT_TOKENS = 64_000;

function resolveCompactionReasoningSettings(
	config: Config,
	stored: ProviderSettings | undefined,
): ReasoningSettings | undefined {
	if (config.reasoningEffort) {
		return { enabled: true, effort: config.reasoningEffort };
	}
	return stored?.reasoning;
}

export function resolveCompactionProviderConfig(
	config: Config,
	providerSettingsManager: ProviderSettingsManager,
): ProviderConfig {
	const stored = providerSettingsManager.getProviderSettings(config.providerId);
	const providerConfig = toProviderConfig({
		...(stored ?? {}),
		provider: config.providerId,
		model: config.modelId,
		apiKey: config.apiKey || stored?.apiKey,
		baseUrl: config.baseUrl ?? stored?.baseUrl,
		headers: config.headers ?? stored?.headers,
		reasoning: resolveCompactionReasoningSettings(config, stored),
	} satisfies ProviderSettings);
	const base = {
		...providerConfig,
		...(config.providerConfig ?? {}),
	};
	return {
		...base,
		providerId: base.providerId ?? config.providerId,
		modelId: base.modelId ?? config.modelId,
		knownModels: base.knownModels ?? config.knownModels,
	};
}

export async function compactInteractiveMessages(input: {
	config: Config;
	providerSettingsManager: ProviderSettingsManager;
	sessionId: string;
	messages: MessageWithMetadata[];
	abortSignal?: AbortSignal;
}): Promise<{
	compacted: boolean;
	canonicalMessages: MessageWithMetadata[];
	compactionState?: SessionCompactionState;
}> {
	const catalogModelInfo = lookupCatalogModel(
		input.config.modelId,
		input.config.knownModels,
	);
	// Shared with the status bar: folds the configured context window and the
	// catalog entry into the same effective limit the runtime uses, so manual
	// compaction budgets a custom model instead of dropping to the 64k
	// fallback. The fallback stays for models with no known limit anywhere.
	const resolvedMaxInputTokens = resolveModelMaxInputTokens(input.config);
	const compactionModelInfo = {
		...(catalogModelInfo ?? {}),
		id: catalogModelInfo?.id ?? input.config.modelId,
		maxInputTokens:
			resolvedMaxInputTokens ??
			catalogModelInfo?.maxInputTokens ??
			(!catalogModelInfo
				? FALLBACK_MANUAL_COMPACTION_MAX_INPUT_TOKENS
				: undefined),
	};
	const compact = createContextCompactionPrepareTurn(
		{
			providerConfig: resolveCompactionProviderConfig(
				input.config,
				input.providerSettingsManager,
			),
			providerId: input.config.providerId,
			modelId: input.config.modelId,
			compaction: {
				...input.config.compaction,
				enabled: true,
			},
			logger: input.config.logger,
			// Forward telemetry + sessionId so manual compactions emit
			// `task.compaction_executed` / `task.compaction_skipped` events
			// alongside auto compactions.
			telemetry: input.config.telemetry,
			sessionId: input.sessionId,
		},
		{ mode: "manual" },
	);
	if (!compact) {
		return { compacted: false, canonicalMessages: input.messages };
	}
	// Manual compaction intentionally summarizes the full canonical transcript
	// instead of reusing a prior sidecar summary, which avoids summary-of-summary
	// drift across repeated `/compact` calls.
	const conversationMessages = input.messages.filter(
		(message) => message.metadata?.displayOnly !== true,
	);
	const result = await compact({
		agentId: "cli",
		conversationId: input.sessionId,
		parentAgentId: null,
		iteration: 0,
		messages: conversationMessages,
		apiMessages: conversationMessages,
		abortSignal: input.abortSignal ?? new AbortController().signal,
		systemPrompt: "",
		tools: [],
		model: {
			id: input.config.modelId,
			provider: input.config.providerId,
			info: compactionModelInfo,
		},
	});
	if (!result?.messages) {
		return { compacted: false, canonicalMessages: input.messages };
	}
	return {
		compacted: true,
		canonicalMessages: input.messages,
		compactionState: createSessionCompactionState({
			sourceMessages: input.messages,
			compactedMessages: result.messages,
			conversationId: input.sessionId,
			systemPrompt: result.systemPrompt,
		}),
	};
}
