/**
 * Bounded result envelope returned by `spawn_agent` to its parent (M2).
 *
 * Success criterion: the amount of information a subagent processes must NOT
 * proportionally grow the parent's context. Only this envelope — a status, a
 * summary clamped to a token budget, and resolvable references — crosses the
 * parent boundary. The subagent's full transcript stays in its own session
 * artifacts; its full final result is archived in the kline store by the
 * consolidator when enabled.
 */

import type { KlineContextStore } from "../../context/kline/types";
import {
	consolidateSubAgentResult,
	type SubAgentConsolidationOutcome,
} from "../../context/kline/subagent-consolidation";

export interface SubAgentResultEnvelope {
	status: "completed" | "failed" | "incomplete";
	/** Summary clamped to the configured token budget. */
	summary: string;
	/** Resolvable references to archived artifacts (kline://original/...). */
	artifacts: string[];
	/** Resolvable references to consolidated knowledge (kline://topic/...). */
	knowledge: string[];
	/** Unresolved aspects the parent may need to follow up on. */
	open_questions: string[];
	/** True when the summary was clamped to the budget. */
	truncated: boolean;
	/** Non-fatal consolidation warnings (parent-visible, bounded). */
	warnings: string[];
}

export const DEFAULT_SUBAGENT_RESULT_MAX_TOKENS = 1_000;

export interface SubAgentResultBudget {
	/** Max tokens of the summary returned to the parent. */
	maxTokens: number;
}

export function resolveSubAgentResultBudget(
	maxTokens: number | undefined,
): SubAgentResultBudget {
	return {
		maxTokens:
			typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
				? Math.floor(maxTokens)
				: DEFAULT_SUBAGENT_RESULT_MAX_TOKENS,
	};
}

export function envelopeStatusFromFinishReason(
	finishReason: string | undefined,
): SubAgentResultEnvelope["status"] {
	switch (finishReason) {
		case "stop":
			return "completed";
		case "aborted":
		case "error":
		case "content-filter":
			return "failed";
		default:
			// "max-tokens", "tool-calls", "unknown" — result may be cut off.
			return "incomplete";
	}
}

/** Clamp summary text to the token budget (chars ≈ tokens × CHARS_PER_TOKEN). */
export function clampSummaryToBudget(
	text: string,
	budget: SubAgentResultBudget,
): { summary: string; truncated: boolean } {
	const maxChars = Math.max(0, Math.floor(budget.maxTokens * 4));
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= maxChars) {
		return { summary: collapsed, truncated: false };
	}
	return {
		summary: `${collapsed.slice(0, Math.max(0, maxChars - 3))}...`,
		truncated: true,
	};
}

/** Extract "open question"-style markers from the result text (bounded). */
export function extractOpenQuestions(text: string): string[] {
	const questions: string[] = [];
	const pattern = /^(?:OPEN QUESTION|OPEN QUESTIONS?)\s*[:\-]\s*(.+)$/gim;
	for (const match of text.matchAll(pattern)) {
		const question = match[1]?.replace(/\s+/g, " ").trim();
		if (question) {
			questions.push(question.slice(0, 300));
		}
		if (questions.length >= 5) {
			break;
		}
	}
	return questions;
}

/** Input the spawn tool hands to result post-processing. */
export interface BuildSubAgentResultEnvelopeInput {
	task: string;
	resultText: string;
	finishReason: string | undefined;
	budget: SubAgentResultBudget;
	/** Optional kline consolidator (kline strategy enabled). */
	consolidator?: (input: {
		task: string;
		resultText: string;
		finishReason: string | undefined;
	}) => Promise<SubAgentConsolidationOutcome | undefined>;
}

export interface SubAgentResultEnvelopeWithOutcome {
	envelope: SubAgentResultEnvelope;
	consolidation?: SubAgentConsolidationOutcome;
}

/**
 * Build the bounded envelope. Consolidation failures degrade to warnings —
 * the envelope must always be produced so the parent keeps working.
 */
export async function buildSubAgentResultEnvelope(
	input: BuildSubAgentResultEnvelopeInput,
): Promise<SubAgentResultEnvelopeWithOutcome> {
	const { summary, truncated } = clampSummaryToBudget(
		input.resultText,
		input.budget,
	);
	const envelope: SubAgentResultEnvelope = {
		status: envelopeStatusFromFinishReason(input.finishReason),
		summary,
		artifacts: [],
		knowledge: [],
		open_questions: extractOpenQuestions(input.resultText),
		truncated,
		warnings: [],
	};
	let consolidation: SubAgentConsolidationOutcome | undefined;
	if (input.consolidator) {
		try {
			consolidation = await input.consolidator({
				task: input.task,
				resultText: input.resultText,
				finishReason: input.finishReason,
			});
		} catch (error) {
			envelope.warnings.push(
				error instanceof Error
					? `result consolidation failed: ${error.message}`
					: "result consolidation failed",
			);
		}
	}
	if (consolidation) {
		if (consolidation.artifactRef) {
			envelope.artifacts.push(consolidation.artifactRef);
		}
		if (consolidation.knowledgeRef) {
			envelope.knowledge.push(consolidation.knowledgeRef);
		}
		if (consolidation.warning) {
			envelope.warnings.push(consolidation.warning);
		}
	}
	return { envelope, consolidation };
}

/** Convenience wrapper used by the local runtime host wiring. */
export function createKlineSubAgentConsolidator(options: {
	store: KlineContextStore;
	sessionId: string;
	parentAgentId: string;
	subAgentId: string;
	conversationId?: string;
}): NonNullable<BuildSubAgentResultEnvelopeInput["consolidator"]> {
	return async ({ task, resultText, finishReason }) => {
		return consolidateSubAgentResult({
			store: options.store,
			sessionId: options.sessionId,
			parentAgentId: options.parentAgentId,
			subAgentId: options.subAgentId,
			...(options.conversationId
				? { conversationId: options.conversationId }
				: {}),
			task,
			resultText,
			finishReason,
		});
	};
}