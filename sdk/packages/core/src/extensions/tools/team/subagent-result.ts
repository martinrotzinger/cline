/**
 * Result envelope returned by `spawn_agent` to its parent (M2/M3).
 *
 * M3 correction — summarize, don't truncate: the parent receives the
 * subagent's complete, self-authored final report. No mechanical token
 * budget is applied to it anywhere; its length follows the complexity of
 * the task. Anything the report does not inline stays reachable through
 * the resolvable references (`kline://original/...`, `kline://topic/...`)
 * and through the subagent's own file-path references.
 *
 * Context-window safety does not come from cutting results:
 * - the tool declares `resultPolicy: "cache-oversized"`, so the core's
 *   protocol-level guard replaces oversized tool results with a bounded,
 *   explicitly marked preview plus a reloadable `cline://cache/...` URI
 *   while the original is retained in history, and
 * - once the regular compaction threshold is reached, kline compaction
 *   consolidates older summaries thematically while preserving the
 *   archived originals.
 */

import type { KlineContextStore } from "../../context/kline/types";
import {
	consolidateSubAgentResult,
	type SubAgentConsolidationOutcome,
} from "../../context/kline/subagent-consolidation";

export interface SubAgentResultEnvelope {
	status: "completed" | "failed" | "incomplete";
	/**
	 * The subagent's complete final report, verbatim (only trimmed). Never
	 * clamped to a token budget by the runtime.
	 */
	summary: string;
	/** Resolvable references to archived artifacts (kline://original/...). */
	artifacts: string[];
	/** Resolvable references to consolidated knowledge (kline://topic/...). */
	knowledge: string[];
	/** Unresolved aspects the parent may need to follow up on. */
	open_questions: string[];
	/**
	 * True only when the subagent run itself ended before it could finish its
	 * report (finishReason "max-tokens"). This reports a fact about the run,
	 * never an artifact of our own post-processing — the runtime does not cut
	 * summaries.
	 */
	truncated: boolean;
	/** Non-fatal consolidation warnings (parent-visible). */
	warnings: string[];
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

/**
 * True when the subagent's own generation was cut off mid-report. This is a
 * fact about the run (the model hit its output limit), never an artifact of
 * our post-processing — the runtime never cuts summaries.
 */
export function subagentRunTruncated(
	finishReason: string | undefined,
): boolean {
	return finishReason === "max-tokens";
}

/** Extract "open question"-style markers from the result text, uncut. */
export function extractOpenQuestions(text: string): string[] {
	const questions: string[] = [];
	const pattern = /^(?:OPEN QUESTION|OPEN QUESTIONS?)\s*[:\-]\s*(.+)$/gim;
	for (const match of text.matchAll(pattern)) {
		const question = match[1]?.replace(/\s+/g, " ").trim();
		if (question) {
			questions.push(question);
		}
	}
	return questions;
}

/** Input the spawn tool hands to result post-processing. */
export interface BuildSubAgentResultEnvelopeInput {
	task: string;
	resultText: string;
	finishReason: string | undefined;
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
 * Build the result envelope. The summary is the subagent's complete report —
 * no budget clamp is applied. Consolidation failures degrade to warnings —
 * the envelope must always be produced so the parent keeps working.
 */
export async function buildSubAgentResultEnvelope(
	input: BuildSubAgentResultEnvelopeInput,
): Promise<SubAgentResultEnvelopeWithOutcome> {
	const envelope: SubAgentResultEnvelope = {
		status: envelopeStatusFromFinishReason(input.finishReason),
		summary: input.resultText.trim(),
		artifacts: [],
		knowledge: [],
		open_questions: extractOpenQuestions(input.resultText),
		truncated: subagentRunTruncated(input.finishReason),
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