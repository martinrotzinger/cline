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

import {
	consolidateSubAgentResult,
	type SubAgentConsolidationOutcome,
} from "../../context/kline/subagent-consolidation";
import type { KlineContextStore } from "../../context/kline/types";

/**
 * M7.2 — what the parent is told about the delegated run.
 *
 * The envelope deliberately carries TWO independent facts, because
 * "the run ended" and "the task is done" are not the same statement:
 *
 * - `status` describes the RUN's technical outcome. It is derived from the
 *   runtime's `finishReason` (never from the model's prose), so a worker
 *   cannot report itself successful by writing "completed" in its report,
 *   and cannot be forced into "incomplete" by mentioning open questions.
 *
 *   | status       | meaning                                                       |
 *   |--------------|---------------------------------------------------------------|
 *   | `completed`  | The run ended normally: the model finished its turn and the    |
 *   |              | runtime stopped on its own (finishReason `completed`).         |
 *   | `incomplete` | The run was cut short by a LIMIT, not by the model deciding    |
 *   |              | it was done (output-token cap, iteration cap, repeated         |
 *   |              | mistakes). The report may be missing its conclusion — treat    |
 *   |              | `truncated`/`open_questions` as load-bearing.                  |
 *   | `failed`     | The run ended in an error or was cancelled before it could     |
 *   |              | produce its report.                                            |
 *
 * - `completion` describes the TASK's CONTENT, as self-declared by the worker
 *   in the first line of its report (`completed` / `partial` / `incomplete` /
 *   `failed`). This is the only place a partially done task is visible; it is
 *   never inferred from prose elsewhere and never overrides `status`.
 *
 * A run can be `status: "completed"` with `completion: "partial"` — that is the
 * normal shape for "worked fine, did not finish everything", and the parent must
 * keep the open questions in that case instead of reading success into it.
 */
export interface SubAgentResultEnvelope {
	/** Technical outcome of the run, derived from the runtime's finishReason. */
	status: "completed" | "failed" | "incomplete";
	/**
	 * The worker's own statement about how much of the TASK it finished,
	 * parsed from the report's first line. `undefined` when the report does not
	 * start with a recognizable status line (e.g. old prompts, or a report
	 * that opens with a heading).
	 */
	completion?: SubAgentCompletion;
	/**
	 * True when the worker declared open questions or unverified details.
	 * These do not make the run `incomplete` — a finished run may legitimately
	 * leave follow-ups — but the parent must not drop them.
	 */
	hasOpenQuestions?: boolean;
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

/**
 * Technical outcome the worker claims for its own task, parsed from the first
 * line of its report. Ordered from most to least complete.
 */
export type SubAgentCompletion =
	| "completed"
	| "partial"
	| "incomplete"
	| "failed";

/**
 * Map the runtime's `AgentFinishReason` to the envelope's run status.
 *
 * M7.2 correction: this function used to switch on MODEL finish reasons
 * (`stop` / `max-tokens` / `tool-calls` / `unknown`), but the value it is
 * given is the RUNTIME's `AgentFinishReason` — `completed` / `max_iterations`
 * / `aborted` / `mistake_limit` / `error` (see
 * `sdk/packages/shared/src/agents/types.ts`). Those vocabularies only overlap
 * on `aborted` and `error`, so every normally finished run fell into the
 * `default` branch and was reported as `incomplete` — the parent then saw
 * `finishReason: "completed"` next to `status: "incomplete"` for a healthy
 * worker. Provider-level reasons (`stop`, `max-tokens`, ...) are still
 * accepted so a caller that passes a raw provider reason keeps the old,
 * conservative interpretation instead of silently reading as success.
 *
 * Nothing here inspects the report text: a worker cannot promote itself to
 * `completed` by writing "completed", and cannot be demoted to `incomplete`
 * by leaving open questions (that is `completion` / `hasOpenQuestions`).
 */
export function envelopeStatusFromFinishReason(
	finishReason: string | undefined,
): SubAgentResultEnvelope["status"] {
	switch (finishReason) {
		// Runtime finish reasons (the normal input).
		case "completed":
		case "stop":
			return "completed";
		// A limit stopped the run, not the model's own decision: the report may
		// be missing its conclusion, so it must not read as success.
		case "max_iterations":
		case "mistake_limit":
		case "max-tokens":
		case "tool-calls":
		case "unknown":
			return "incomplete";
		case "aborted":
		case "error":
		case "content-filter":
			return "failed";
		default:
			// An unrecognized reason means the run's outcome cannot be verified.
			// Reporting `completed` would be an unfounded success claim, so this
			// stays `incomplete` — as it was before M7.2.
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
	const pattern = /^(?:OPEN QUESTION|OPEN QUESTIONS?)\s*[:-]\s*(.+)$/gim;
	for (const match of text.matchAll(pattern)) {
		const question = match[1]?.replace(/\s+/g, " ").trim();
		if (question) {
			questions.push(question);
		}
	}
	return questions;
}

/**
 * Parse the worker's self-declared task completion from the first line of its
 * report, per the result contract ("First line: status — ...").
 *
 * This is the CONTENT half of the envelope and is intentionally separate from
 * `status` (the run's technical outcome). It tolerates the report shapes that
 * actually reach us: a bare word, a word with a dash or colon, trailing prose,
 * and the `partial` / `partially completed` spelling a worker uses when it
 * finished only part of its assignment.
 *
 * Returns `undefined` when the first line does not declare a status — that is
 * "not stated", which must never be read as either success or failure.
 */
export function parseCompletionClaim(
	text: string,
): SubAgentCompletion | undefined {
	const firstLine = text
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!firstLine) {
		return undefined;
	}
	// Strip list/emphasis decoration a model may put around the word.
	const cleaned = firstLine
		.replace(/^[-*+>#\s]+/, "")
		.replace(/[*_`]/g, "")
		.trim();
	const match = cleaned.match(
		/^(completed|complete|partial(?:ly)?(?:\s+completed)?|incomplete|failed)\b/i,
	);
	if (!match) {
		return undefined;
	}
	const word = match[1]?.toLowerCase() ?? "";
	if (word.startsWith("partial")) {
		return "partial";
	}
	// "complete" is the adjective spelling of the same claim as "completed".
	return word === "complete" ? "completed" : (word as SubAgentCompletion);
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
	const openQuestions = extractOpenQuestions(input.resultText);
	const completion = parseCompletionClaim(input.resultText);
	const envelope: SubAgentResultEnvelope = {
		status: envelopeStatusFromFinishReason(input.finishReason),
		...(completion ? { completion } : {}),
		summary: input.resultText.trim(),
		artifacts: [],
		knowledge: [],
		open_questions: openQuestions,
		hasOpenQuestions: openQuestions.length > 0,
		truncated: subagentRunTruncated(input.finishReason),
		warnings: [],
	};
	// Two facts that the status alone cannot express, surfaced where the parent
	// actually reads them (the summary it is handed). Neither changes `status`:
	// a finished run stays `completed` even when the worker says it only got
	// part of the way, so nothing about an unfinished task is lost.
	if (
		envelope.status === "completed" &&
		(completion === "partial" ||
			completion === "incomplete" ||
			completion === "failed")
	) {
		envelope.warnings.push(
			`The run finished normally but the worker reports its task as ${completion}; treat the open questions and remaining work as outstanding.`,
		);
	}
	if (envelope.status !== "completed" && completion === "completed") {
		envelope.warnings.push(
			`The worker reports its task as completed, but the run was stopped by the runtime (${input.finishReason ?? "unknown reason"}); the report may be cut off.`,
		);
	}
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
