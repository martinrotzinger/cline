/**
 * Kline compaction strategy: folds old messages out of the active context
 * while preserving them as immutable, referenceable artifacts and
 * consolidating durable knowledge into thematic topic files. See
 * docs/kline/architecture.md.
 *
 * Failure semantics mirror the agentic strategy: every failure mode here is a
 * *decline* (returns `undefined`) so the wrapper falls back to basic
 * compaction — the baseline reliability contract is untouched.
 */

import type { BasicLogger } from "@cline/shared";
import { countUserRunMessages } from "../../session/user-run-messages";
import type {
	CoreCompactionContext,
	CoreCompactionResult,
	CoreCompactionSummarizerConfig,
} from "../../types/config";
import type { ProviderConfig } from "../../types/provider-settings";
import { buildBudgetProjection } from "./budget-projection";
import {
	buildSummaryMessage,
	estimateTokens,
	extractFileOps,
	findCutIndex,
	findLatestSummaryIndex,
	resolveProviderMaxInputTokens,
	resolveSummarizerConfig,
} from "./compaction-shared";
import { generateSummary } from "./summary-generation";
import {
	type KlineContextStore,
	type KlineExtraction,
	type KlineExtractionRequest,
	type KlineExtractor,
	type KlineExtractorUsage,
} from "./kline/types";
import { KLINE_LIMITS } from "./kline/thematic-store";
import { serializeFoldedMessages } from "./kline/extraction-parser";
import { KlineExtractionError } from "./kline/extraction-parser";
import { parseExtractionResponse } from "./kline/extraction-parser";
import { createKlineContextStore } from "./kline/kline-store";

const MIN_KLINE_INPUT_TOKENS = 1_024;
const DEFAULT_KLINE_OUTPUT_TOKENS = 8_192;
const KLINE_SYSTEM_PROMPT = `You are the consolidation step of a persistent memory system.
Fold the provided conversation messages into a strict JSON object with exactly these keys:
{
  "activeContext": string,          // compact continuation note: goal, current state, next steps. Keep it under 120 words. This replaces the folded messages in the working context.
  "bindingDecisions": [             // decisions that must survive ALL future compactions verbatim
    { "text": string, "verified": boolean, "sources": ["kline://..."] }
  ],
  "topicUpdates": [                 // thematic knowledge, organized by subject
    { "topic": string,              // short lowercase-hyphen slug, create or update
      "overview": string,           // one-line overview of the topic (refreshed)
      "entries": [ { "kind": "decision|finding|issue|test-result|open-question|contradiction|state", "text": string, "verified": boolean, "sources": ["kline://..."], "supersedes": ["entry-id"] } ] }
  ]
}
Rules:
- Cite sources: every entry whose text is backed by a specific message must list the REF line (kline://original/...) given above that message. verified=true REQUIRES at least one source ref; without a ref use verified=false.
- Keep entries atomic and factual; one fact per entry. Do not copy large file contents into entries.
- Use "contradiction" entries (and "supersedes") when newer information replaces older entries.
- Respond with ONLY the JSON object, no surrounding prose.`;

function buildExtractionPrompt(request: KlineExtractionRequest): string {
	const previous =
		request.previousActiveContext !== undefined
			? `\n<previous_active_context>\n${request.previousActiveContext}\n</previous_active_context>\n`
			: "";
	return `<topic_index>
${request.topicIndex}
</topic_index>
<recent_entries>
${request.recentEntries}
</recent_entries>${previous}<new_messages>
${serializeFoldedMessages(request.foldedMessages, request.records)}
</new_messages>

Consolidate the new messages per the system instructions. Reuse existing topics from the topic index where appropriate instead of creating near-duplicate topics.`;
}

function fitMessagesToTokenBudget(
	messages: CoreCompactionContext["messages"],
	maxTokens: number,
	estimate: (message: CoreCompactionContext["messages"][number]) => number,
): CoreCompactionContext["messages"] {
	// Keep the newest messages that fit; the store already archived everything,
	// so dropping the oldest from the extraction view loses nothing durably.
	const kept: number[] = [];
	let total = 0;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const cost = estimate(messages[index]);
		if (kept.length > 0 && total + cost > maxTokens) {
			break;
		}
		total += cost;
		kept.push(index);
	}
	kept.reverse();
	return kept.map((index) => messages[index]);
}

/** Default extractor: summarizer-model call + deterministic JSON parsing. */
export function createDefaultKlineExtractor(options: {
	providerConfig: ProviderConfig;
}): KlineExtractor {
	return async (request) => {
		const prompt = buildExtractionPrompt(request);
		const result = await generateSummary({
			providerConfig: options.providerConfig,
			systemPrompt: KLINE_SYSTEM_PROMPT,
			request: prompt,
			signal: options.providerConfig.abortSignal,
		});
		const raw = result.text.trim();
		if (!raw) {
			throw new KlineExtractionError("extraction returned no content");
		}
		const extraction = parseExtractionResponse(raw);
		return {
			extraction,
			usage: {
				inputTokens: estimateTokens(prompt.length),
				outputTokens: estimateTokens(raw.length),
			},
		};
	};
}

function composeSummaryText(input: {
	extraction: KlineExtraction;
	topicIndex: string;
	rootDir: string;
}): string {
	const sections: string[] = [];
	sections.push(`## Active Context\n\n${input.extraction.activeContext.trim()}`);
	if (input.extraction.bindingDecisions.length > 0) {
		const lines = input.extraction.bindingDecisions.map((decision) => {
			const marker = decision.verified ? "x" : " ";
			const suffix = decision.verified ? "" : " (unverified)";
			return `- [${marker}] ${decision.text}${suffix}`;
		});
		sections.push(`## Binding Decisions\n\n${lines.join("\n")}`);
	}
	const retrievalHint = [
		"## Topic Index",
		"",
		input.topicIndex,
		"",
		"## Archived Originals",
		"",
		"Details folded out of this context were consolidated into thematic topic files under:",
		"",
		input.rootDir,
		"",
		"Retrieval with read_files (path = the URI): `kline://topic/{slug}` → topic file; `kline://original/{agent}/{span}#L{line}` → the exact archived original message. Topic files list their sources as original references — resolve them the same way when details are needed.",
	].join("\n");
	sections.push(retrievalHint);
	return sections.join("\n\n");
}

/**
 * Run one kline compaction pass. Returns `undefined` (decline) when there is
 * nothing to fold, the store is busy/unavailable, or extraction fails — the
 * wrapper then falls back to basic compaction.
 */
export async function runKlineCompaction(options: {
	context: CoreCompactionContext;
	providerConfig: ProviderConfig;
	summarizer?: CoreCompactionSummarizerConfig;
	preserveRecentTokens: number;
	estimateMessageTokens: (message: CoreCompactionContext["messages"][number]) => number;
	logger?: BasicLogger;
	/** Injectable store (tests); defaults to the session-artifacts-backed store. */
	store?: KlineContextStore;
	/** Injectable extractor (tests); defaults to the summarizer-model extractor. */
	extractor?: KlineExtractor;
	/** Overrides the kline root dir when no store is injected. */
	klineRootDir?: string;
}): Promise<CoreCompactionResult | undefined> {
	const messages = options.context.messages;
	if (messages.length < 2) {
		return undefined;
	}

	const cutIndex = findCutIndex(
		messages,
		options.preserveRecentTokens,
		options.estimateMessageTokens,
	);
	if (cutIndex <= 0 || cutIndex >= messages.length) {
		return undefined;
	}
	const messagesToSummarize = messages.slice(0, cutIndex);
	const latestSummaryIndex = findLatestSummaryIndex(messagesToSummarize);
	const newMessagesToFold =
		latestSummaryIndex >= 0
			? messagesToSummarize.slice(latestSummaryIndex + 1)
			: messagesToSummarize;
	if (newMessagesToFold.length === 0) {
		return undefined;
	}

	const store =
		options.store ??
		createKlineContextStore({
			// Key the store off the STABLE session id. `conversationId` is
			// regenerated per run and per process by the conversation store,
			// which would strand the thematic memory and orphan binding
			// decisions on every new run / restart.
			sessionId: options.context.sessionId ?? options.context.conversationId,
			rootDir: options.klineRootDir,
		});

	// 1. Durability first: archive the originals BEFORE any LLM call so a
	// failed extraction or crash never loses what compaction drops.
	let records;
	try {
		records = await store.originals.persistMessages(
			options.context.agentId,
			newMessagesToFold,
		);
	} catch (error) {
		options.logger?.log(
			"Kline compaction declined: failed to persist original artifacts",
			{
				severity: "warn",
				...(error instanceof Error
					? { errorName: error.name, errorMessage: error.message }
					: { errorMessage: String(error) }),
			},
		);
		return undefined;
	}

	// 2. Build the extraction view within the summarizer's input budget.
	const summarizerProviderConfig = resolveSummarizerConfig({
		activeProviderConfig: options.providerConfig,
		summarizer: options.summarizer,
	});
	const summarizerInputLimit =
		resolveProviderMaxInputTokens(summarizerProviderConfig) ??
		MIN_KLINE_INPUT_TOKENS;
	const previousActiveContext = await store.thematic
		.readActiveContext()
		.catch(() => undefined);
	const topicIndex = await store.thematic
		.readTopicIndex()
		.catch(() => "(no topics recorded yet)");
	const recentEntries = await store.thematic
		.readRecentEntries(KLINE_LIMITS.recentEntriesPerTopic)
		.catch(() => "(no entries recorded yet)");
	const promptOverheadTokens = estimateTokens(
		KLINE_SYSTEM_PROMPT.length + topicIndex.length + recentEntries.length,
	);
	const availableInputTokens = Math.max(
		MIN_KLINE_INPUT_TOKENS,
		summarizerInputLimit - promptOverheadTokens,
	);
	const budgeted = buildBudgetProjection({
		messages: newMessagesToFold,
		targetTokens: availableInputTokens,
		policyIntent: "agentic_summary",
		estimateMessageTokens: options.estimateMessageTokens,
	});
	const extractionViewMessages =
		budgeted.status === "failed"
			? fitMessagesToTokenBudget(
					newMessagesToFold,
					availableInputTokens,
					options.estimateMessageTokens,
				)
			: budgeted.messages;

	// 3. Extract (LLM or injected) and apply to the thematic store.
	const extractor =
		options.extractor ??
		createDefaultKlineExtractor({ providerConfig: summarizerProviderConfig });
	const tokensBefore = messages.reduce(
		(total, message) => total + options.estimateMessageTokens(message),
		0,
	);
	const startedAt = Date.now();
	let extraction: KlineExtraction;
	let usage: KlineExtractorUsage | undefined;
	try {
		const extractionResult = await extractor({
			foldedMessages: extractionViewMessages,
			records,
			topicIndex,
			recentEntries,
			...(previousActiveContext !== undefined ? { previousActiveContext } : {}),
			budget: {
				maxInputTokens: availableInputTokens,
				maxOutputTokens: DEFAULT_KLINE_OUTPUT_TOKENS,
			},
		});
		extraction = extractionResult.extraction;
		usage = extractionResult.usage;
	} catch (error) {
		if (
			error instanceof Error &&
			(error.name === "AbortError" || error.name === "AgentRuntimeAbortError")
		) {
			throw error;
		}
		options.logger?.log("Kline compaction declined: extraction failed", {
			severity: "warn",
			...(error instanceof Error
				? { errorName: error.name, errorMessage: error.message }
				: { errorMessage: String(error) }),
		});
		return undefined;
	}
	if (
		!extraction.activeContext &&
		extraction.bindingDecisions.length === 0 &&
		extraction.topicUpdates.length === 0
	) {
		options.logger?.log(
			"Kline compaction declined: extraction produced no usable content",
			{ severity: "warn" },
		);
		return undefined;
	}

	const spanId = records[0]?.spanId ?? "unknown";
	let applyResult;
	try {
		applyResult = await store.thematic.applyExtraction({
			sessionId: options.context.sessionId ?? options.context.conversationId,
			agentId: options.context.agentId,
			spanId,
			extraction,
		});
	} catch (error) {
		if (
			error instanceof Error &&
			(error.name === "AbortError" || error.name === "AgentRuntimeAbortError")
		) {
			throw error;
		}
		options.logger?.log(
			"Kline compaction declined: thematic store rejected the extraction",
			{
				severity: "warn",
				...(error instanceof Error
					? { errorName: error.name, errorMessage: error.message }
					: { errorMessage: String(error) }),
			},
		);
		return undefined;
	}

	// 4. Compose the compaction summary message (same metadata contract as the
	// agentic strategy so display and projection keep working).
	const summary = composeSummaryText({
		extraction,
		topicIndex: applyResult.topicIndex,
		rootDir: store.rootDir,
	});
	const fileOps = extractFileOps(messagesToSummarize);
	const resultMessages = [
		buildSummaryMessage({
			summary,
			fileOps,
			tokensBefore,
			userRunSpan: countUserRunMessages(messagesToSummarize),
		}),
		...messages.slice(cutIndex),
	];
	const tokensAfter = resultMessages.reduce(
		(total, message) => total + options.estimateMessageTokens(message),
		0,
	);

	void store.thematic
		.appendMetrics({
			ts: new Date().toISOString(),
			sessionId: options.context.sessionId ?? options.context.conversationId,
			agentId: options.context.agentId,
			spanId,
			mode: options.context.mode,
			strategy: "kline",
			messagesFolded: newMessagesToFold.length,
			messagesKept: messages.length - cutIndex,
			tokensBefore,
			tokensAfter,
			originalChars: serializeFoldedMessages(newMessagesToFold, records).length,
			topicsCreated: applyResult.createdTopics.length,
			topicsUpdated: applyResult.updatedTopics.length,
			entriesWritten: applyResult.entriesWritten,
			extractionInputTokens: usage?.inputTokens,
			extractionOutputTokens: usage?.outputTokens,
			durationMs: Date.now() - startedAt,
		})
		.catch(() => undefined);

	options.logger?.debug("Performed kline compaction", {
		messagesBefore: messages.length,
		messagesAfter: resultMessages.length,
		messagesFolded: newMessagesToFold.length,
		messagesPreserved: messages.length - cutIndex,
		tokensBefore,
		tokensAfter,
		spanId,
		createdTopics: applyResult.createdTopics,
		updatedTopics: applyResult.updatedTopics,
		entriesWritten: applyResult.entriesWritten,
		warnings: [...extraction.warnings, ...applyResult.warnings],
		rootDir: store.rootDir,
	});

	return {
		messages: resultMessages,
		budget: {
			policyIntent: "agentic_summary",
			actionCount: budgeted.actions.filter(
				(action) =>
					action.reason === "over_budget" ||
					action.reason === "tool_pair_boundary",
			).length,
			warningCount: budgeted.warnings.length,
			liveTailHandling: budgeted.liveTailHandling,
		},
	};
}

