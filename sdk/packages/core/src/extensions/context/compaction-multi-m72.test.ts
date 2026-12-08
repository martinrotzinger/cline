/**
 * M7.2: an isolated, deterministic multi-compaction scenario.
 *
 * No real LLM runs: the "model" is a scripted fake that appends a fixed amount
 * of text per turn, so the number of automatic compactions is decided purely by
 * the arithmetic under test (budget -> 0.9 trigger -> estimated request size).
 * What this asserts is the property the operator cares about:
 *
 * 1. a small artificial context window forces MORE THAN ONE automatic
 *    compaction in a single conversation, and
 * 2. the working state survives: the original task and the later turns are
 *    still in the transcript after every compaction, and the compaction state
 *    keeps projecting cleanly instead of being dropped.
 */
import type { MessageWithMetadata } from "@cline/shared";
import { describe, expect, it } from "vitest";
import {
	createSessionCompactionState,
	projectSessionCompactionState,
	type SessionCompactionState,
} from "../../session/models/session-compaction";
import type {
	CoreCompactionContext,
	CoreCompactionResult,
} from "../../types/config";
import { runBasicCompaction } from "./basic-compaction";
import { createContextCompactionPrepareTurn } from "./compaction";
import { createTokenEstimator } from "./compaction-shared";

/** A deliberately small window so two compactions happen quickly. */
const SMALL_WINDOW = 24_000;
const MODEL_ID = "small-window-model";

/** Marker carried by the original task; must survive every compaction. */
const TASK_MARKER = "ORIGINAL-TASK-DO-NOT-LOSE";
/** Marker appended by the final turn; must survive too. */
const LATEST_MARKER = "LATEST-WORK-ITEM";

const systemPrompt = "You are a careful engineer.";

/** Scripted "assistant works for a while" turn: large, but not the task. */
const workChunk = (turn: number) =>
	`turn ${turn} analysis: ${"detail ".repeat(2200)}`;

describe("M7.2 multi-compaction with an artificial small window", () => {
	it("performs at least two automatic compactions and keeps the working state", async () => {
		let state: SessionCompactionState | undefined;
		let compactions = 0;
		const compactionSizes: number[] = [];

		const prepareTurn = createContextCompactionPrepareTurn({
			providerId: "openai-compatible",
			modelId: MODEL_ID,
			compaction: {
				enabled: true,
				compact: (context: CoreCompactionContext) => {
					compactions += 1;
					compactionSizes.push(context.messages.length);
					return runBasicCompactionResult(context);
				},
			},
		});
		expect(prepareTurn).toBeDefined();
		if (!prepareTurn) return;

		// The verified budget the runtime would pass in `model.info`.
		const info = {
			id: MODEL_ID,
			maxInputTokens: SMALL_WINDOW,
			maxTokens: 2_000,
		};

		let messages: MessageWithMetadata[] = [
			{ role: "user", content: `<user_input>${TASK_MARKER}</user_input>` },
		];
		/** The exact messages the last persisted state was computed over. */
		let sourceMessages: MessageWithMetadata[] = messages;

		const runTurn = async (turn: number) => {
			messages = [
				...messages,
				{ role: "assistant", content: workChunk(turn) },
				{ role: "user", content: `continue with step ${turn}` },
			];
			// Re-compaction starts from the projected state, exactly like the
			// host does between turns.
			const projected = state
				? projectSessionCompactionState(state, messages)
				: undefined;
			const effective = projected ?? messages;
			const result = await prepareTurn({
				agentId: "agent-1",
				conversationId: "conv-multi",
				parentAgentId: null,
				iteration: turn,
				abortSignal: new AbortController().signal,
				systemPrompt,
				tools: [],
				messages: effective,
				apiMessages: effective,
				model: { id: MODEL_ID, provider: "openai-compatible", info },
				emitStatusNotice: () => {},
			});
			if (!result?.messages) {
				return { compacted: false, messages: effective };
			}
			// Host contract: persist the state over the messages it was
			// computed from, then serve the projection.
			sourceMessages = effective;
			state = createSessionCompactionState({
				sourceMessages: effective,
				compactedMessages: result.messages,
				conversationId: "conv-multi",
				systemPrompt,
			});
			return {
				compacted: true,
				messages: projectSessionCompactionState(state, effective) ?? effective,
			};
		};

		let compactedTurns = 0;
		let last: MessageWithMetadata[] = messages;
		// Enough turns that a 24K window must compact repeatedly.
		for (let turn = 1; turn <= 8; turn += 1) {
			const outcome = await runTurn(turn);
			last = outcome.messages;
			if (outcome.compacted) {
				compactedTurns += 1;
			}
		}

		// (1) More than one automatic compaction happened in this conversation.
		expect(compactions).toBeGreaterThanOrEqual(2);
		expect(compactedTurns).toBeGreaterThanOrEqual(2);
		expect(compactionSizes.every((size) => size > 0)).toBe(true);

		// (2) The working state survived: the original task is still present in
		// the projection after all compactions (basic compaction keeps the
		// latest typed user prompt and the task that started the conversation).
		const flattened = flatten(last);
		expect(flattened).toContain(TASK_MARKER);

		// (3) The compaction state stayed valid across the whole conversation:
		// it still projects onto the source transcript it was computed from
		// (i.e. the second compaction did not invalidate the first one's state).
		if (state) {
			expect(
				projectSessionCompactionState(state, sourceMessages),
			).toBeDefined();
			// And the projection is the compacted form, not a rejection.
			expect(state.messages.length).toBeLessThan(sourceMessages.length);
		}

		// (4) The final turn is preserved: nothing compacted away the newest work.
		messages = [
			...last,
			{ role: "user", content: `<user_input>${LATEST_MARKER}</user_input>` },
		];
		const finalProjection =
			(state && projectSessionCompactionState(state, messages)) ?? messages;
		expect(flatten(finalProjection)).toContain(LATEST_MARKER);
	});
});

/**
 * Flatten a transcript to searchable text. Message content is rich (an array of
 * typed blocks), so a naive `String(content)` would only ever yield
 * `[object Object]`.
 */
function flatten(messages: readonly MessageWithMetadata[]): string {
	return messages
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: JSON.stringify(message.content),
		)
		.join("\n");
}

/** Adapter: real basic compaction over the real estimator, no LLM involved. */
const estimateMessageTokens = createTokenEstimator();
function runBasicCompactionResult(
	context: CoreCompactionContext,
): CoreCompactionResult | undefined {
	return runBasicCompaction({ context, estimateMessageTokens });
}
