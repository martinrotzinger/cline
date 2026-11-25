/**
 * Controlled handover of subagent results into the shared thematic memory
 * (M2). A subagent never writes to the thematic store directly: its full
 * result is persisted as an immutable original span (lock-free), and the
 * resulting entries are consolidated through the same validated
 * `applyExtraction` path used by kline compaction — journal, caps, lock,
 * idempotent replay all apply unchanged.
 *
 * Consolidation is best-effort: a busy store or any store error degrades to a
 * warning. The subagent result itself is already durable (span) and still in
 * the parent transcript, so the parent's next kline compaction re-consolidates
 * it. Parallel `spawn_agent` calls are serialized in-process via a promise
 * chain; cross-process contention declines on the store lock.
 */

import type { MessageWithMetadata } from "@cline/shared";
import { CHARS_PER_TOKEN } from "../compaction-shared";
import type { KlineContextStore } from "./types";

/** Cap for one consolidated subagent entry's text. */
const MAX_SUBAGENT_ENTRY_CHARS = 1_500;
/** Cap for the topic overview derived from the task text. */
const MAX_OVERVIEW_CHARS = 200;

/** Serialize in-process consolidations (parallel spawn_agent calls). */
let consolidationChain: Promise<unknown> = Promise.resolve();
function serializeConsolidation<T>(run: () => Promise<T>): Promise<T> {
	const next = consolidationChain.then(run, run);
	consolidationChain = next.catch(() => undefined);
	return next;
}

/** Deterministic topic slug for a subagent task (same task → same topic). */
export function buildSubAgentTopicSlug(task: string): string {
	const slug = task
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return `subagent-${slug || "task"}`;
}

export interface SubAgentConsolidationInput {
	store: KlineContextStore;
	/** Stable root session id (kline store ownership). */
	sessionId: string;
	parentAgentId: string;
	subAgentId: string;
	/** Subagent conversation id (provenance in the persisted record). */
	conversationId?: string;
	task: string;
	/** FULL subagent result text (unclamped) — persisted verbatim. */
	resultText: string;
	usage?: { inputTokens?: number; outputTokens?: number };
	finishReason?: string;
}

export interface SubAgentConsolidationOutcome {
	/** True when the thematic store accepted the consolidation. */
	ok: boolean;
	/** Reference to the archived full result (valid even when `ok` is false). */
	artifactRef?: string;
	artifactPath?: string;
	/** Topic the result was consolidated under. */
	topic?: string;
	/** `kline://topic/{slug}` when consolidated. */
	knowledgeRef?: string;
	warning?: string;
}

/**
 * Persist the subagent result as an original span and consolidate a
 * deterministic finding entry into the shared thematic memory. Never throws:
 * failures surface as `{ok: false, warning}`.
 */
export async function consolidateSubAgentResult(
	input: SubAgentConsolidationInput,
): Promise<SubAgentConsolidationOutcome> {
	const outcome: SubAgentConsolidationOutcome = { ok: false };
	if (!input.resultText.trim()) {
		outcome.warning = "subagent result was empty; nothing to consolidate";
		return outcome;
	}
	try {
		return await serializeConsolidation(async () => {
			// 1. Durability: archive the full result before touching the
			// thematic store. persistMessages is append-only (new span) and
			// does not take the thematic lock.
			const recordMessage: MessageWithMetadata = {
				role: "assistant",
				content: input.resultText,
				metadata: {
					kind: "subagent_result",
					subAgentId: input.subAgentId,
					...(input.conversationId
						? { conversationId: input.conversationId }
						: {}),
					...(input.usage ? { usage: { ...input.usage } } : {}),
					...(input.finishReason ? { finishReason: input.finishReason } : {}),
				},
			};
			const records = await input.store.originals.persistMessages(
				input.subAgentId,
				[recordMessage],
			);
			const record = records[0];
			if (!record) {
				return {
					...outcome,
					warning: "failed to persist subagent result span",
				};
			}
			outcome.artifactRef = record.ref;
			outcome.artifactPath = record.absolutePath;

			// 2. Controlled consolidation through the standard validated path.
			const summary = input.resultText
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, MAX_SUBAGENT_ENTRY_CHARS);
			const usageNote =
				input.usage?.inputTokens !== undefined ||
				input.usage?.outputTokens !== undefined
					? ` (subagent usage: ${input.usage?.inputTokens ?? "?"} in / ${input.usage?.outputTokens ?? "?"} out tokens)`
					: "";
			const topic = buildSubAgentTopicSlug(input.task);
			try {
				await input.store.thematic.applyExtraction({
					sessionId: input.sessionId,
					agentId: input.parentAgentId,
					spanId: record.spanId,
					extraction: {
						// Never touch the parent's active context from here; the
						// parent's own compaction owns that file.
						activeContext: "",
						bindingDecisions: [],
						topicUpdates: [
							{
								topic,
								overview: input.task
									.replace(/\s+/g, " ")
									.trim()
									.slice(0, MAX_OVERVIEW_CHARS),
								entries: [
									{
										id: "",
										kind: "finding",
										verified: true,
										text: `${summary}${usageNote}`,
										sources: [record.ref],
										supersedes: [],
									},
								],
							},
						],
						warnings: [],
					},
				});
				outcome.ok = true;
				outcome.topic = topic;
				outcome.knowledgeRef = `kline://topic/${topic}`;
			} catch (error) {
				outcome.warning =
					error instanceof Error
						? `thematic consolidation declined: ${error.message}`
						: "thematic consolidation declined";
			}
			return outcome;
		});
	} catch (error) {
		return {
			...outcome,
			warning:
				error instanceof Error
					? `subagent consolidation failed: ${error.message}`
					: "subagent consolidation failed",
		};
	}
}

/** Token budget → character budget for the parent-facing summary. */
export function resultBudgetToChars(maxTokens: number): number {
	return Math.max(CHARS_PER_TOKEN, Math.floor(maxTokens * CHARS_PER_TOKEN));
}