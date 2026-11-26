/**
 * Kline persistent thematic context — shared types.
 *
 * Kline keeps the main agent's active context small by (1) preserving original
 * messages as immutable, referenceable artifacts, (2) consolidating durable
 * knowledge into thematic topic files, and (3) compacting the active context
 * to a summary + topic index. See docs/kline/architecture.md.
 */

import type { MessageWithMetadata } from "@cline/shared";

/** Reference to one persisted original message line. Minted by the store, never by the model. */
export const KLINE_REF_PREFIX = "kline://original/";

export interface KlineOriginalRecord {
	/** `kline://original/{agentId}/{spanId}#L{line}` */
	ref: string;
	agentId: string;
	spanId: string;
	/** 1-based physical line inside the span JSONL file. */
	line: number;
	messageId?: string;
	role: MessageWithMetadata["role"];
	ts?: number;
	/** Absolute path of the span file (readable by read_files). */
	absolutePath: string;
}

export interface KlineSpanInfo {
	spanId: string;
	file: string;
	lines: number;
	createdAt: string;
	agentId: string;
}

export interface KlineOriginalIndex {
	version: 1;
	spans: Record<string, KlineSpanInfo>;
}

export type KlineEntryKind =
	| "decision"
	| "finding"
	| "issue"
	| "test-result"
	| "open-question"
	| "contradiction"
	| "state";

export interface KlineEntry {
	/** Deterministic id (`{spanId}:{n}`) — journal replay is idempotent. */
	id: string;
	kind: KlineEntryKind;
	/** Only true when at least one valid original reference backs the entry. */
	verified: boolean;
	text: string;
	sources: string[];
	/** Entry ids this entry supersedes (explicit contradiction handling). */
	supersedes: string[];
}

export interface KlineTopicUpdate {
	/** Slug (lowercase, hyphenated). Existing topics are updated, new ones created. */
	topic: string;
	/** One-line overview (refreshed on update). */
	overview?: string;
	entries: KlineEntry[];
}

export interface KlineBindingDecision {
	text: string;
	verified: boolean;
	sources: string[];
}

export interface KlineExtraction {
	/** Compact active-context summary (goal/state/next) — bounded length. */
	activeContext: string;
	bindingDecisions: KlineBindingDecision[];
	topicUpdates: KlineTopicUpdate[];
	/** Parser/validation warnings (invalid refs, truncated sections). */
	warnings: string[];
}

export interface KlineExtractionRequest {
	/** Messages being folded out of the active context this compaction. */
	foldedMessages: readonly MessageWithMetadata[];
	/** Records minted for the folded messages (valid reference set). */
	records: readonly KlineOriginalRecord[];
	/** Rendered topic index (topic + overview + entry counts). */
	topicIndex: string;
	/** Recent entry headers per topic (bounded) for contradiction detection. */
	recentEntries: string;
	/** Previous active context text, when a kline compaction ran before. */
	previousActiveContext?: string;
	budget: {
		maxInputTokens: number;
		maxOutputTokens: number;
	};
}

export interface KlineExtractorUsage {
	inputTokens?: number;
	outputTokens?: number;
}

export type KlineExtractor = (
	request: KlineExtractionRequest,
) => Promise<{ extraction: KlineExtraction; usage?: KlineExtractorUsage }>;

export interface KlineApplyResult {
	/** Topics created by this consolidation. */
	createdTopics: string[];
	/** Topics updated by this consolidation. */
	updatedTopics: string[];
	/** Entries written by this consolidation. */
	entriesWritten: number;
	/** Warnings produced by consolidation (caps, dropped entries). */
	warnings: string[];
}

export interface KlineMetricsRecord {
	ts: string;
	sessionId: string;
	agentId: string;
	spanId: string;
	mode: string;
	strategy: "kline";
	messagesFolded: number;
	messagesKept: number;
	tokensBefore: number;
	tokensAfter: number;
	originalChars: number;
	topicsCreated: number;
	topicsUpdated: number;
	entriesWritten: number;
	extractionInputTokens?: number;
	extractionOutputTokens?: number;
	durationMs: number;
}

/** Persistence surface used by the kline compaction strategy. */
export interface KlineContextStore {
	/** Absolute root of this session's kline store (for retrieval hints). */
	readonly rootDir: string;
	readonly originals: {
		persistMessages(
			agentId: string,
			messages: readonly MessageWithMetadata[],
		): Promise<KlineOriginalRecord[]>;
		/** All records for one agent across spans (with archived message). */
		readAgentRecords(
			agentId: string,
		): Promise<
			Array<KlineOriginalRecord & { message?: MessageWithMetadata }>
		>;
		validateRefs(refs: readonly string[]): Promise<Set<string>>;
		resolveRef(
			ref: string,
		): Promise<{ absolutePath: string; line: number } | undefined>;
		readRecord(
			ref: string,
		): Promise<{ message: MessageWithMetadata; line: number } | undefined>;
	};
	readonly thematic: {
		applyExtraction(input: {
			sessionId: string;
			agentId: string;
			spanId: string;
			extraction: KlineExtraction;
		}): Promise<KlineApplyResult & { topicIndex: string }>;
		readTopicIndex(): Promise<string>;
		readRecentEntries(maxEntriesPerTopic: number): Promise<string>;
		readActiveContext(): Promise<string | undefined>;
		/** Deterministic binding decisions (verified first). */
		readBindingDecisions(): Promise<KlineBindingDecision[]>;
		appendMetrics(record: KlineMetricsRecord): Promise<void>;
	};
}
