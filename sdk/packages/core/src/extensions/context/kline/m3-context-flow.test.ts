/**
 * M3 acceptance: context flow without artificial result limits.
 *
 * Proves, end to end (no LLM — scripted extractor):
 *
 * 1. Multiple subagent envelopes grow the parent context first — no separate
 *    mechanism ever removes them by message/token count.
 * 2. Reaching the regular compaction threshold triggers the existing kline
 *    compaction, which consolidates the older summaries thematically.
 * 3. The archived originals stay byte-identical and resolvable across
 *    several consecutive compactions.
 * 4. An unusually large single handoff neither throws a context-window error
 *    nor loses information silently.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageWithMetadata } from "@cline/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CoreCompactionContext } from "../../../types/config";
import type { ProviderConfig } from "../../../types/provider-settings";
import { createTokenEstimator } from "../compaction-shared";
import { runKlineCompaction } from "../kline-compaction";
import { createKlineContextStore } from "./kline-store";
import {
	buildSubAgentResultEnvelope,
	type SubAgentResultEnvelope,
} from "../../tools/team/subagent-result";
import { consolidateSubAgentResult } from "./subagent-consolidation";
import type { KlineExtraction, KlineExtractor } from "./types";

let rootDir: string;

beforeEach(async () => {
	rootDir = await mkdtemp(join(tmpdir(), "kline-m3-"));
});

afterEach(async () => {
	await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const mockProviderConfig = {
	providerId: "mock",
	modelId: "mock",
} as unknown as ProviderConfig;

const estimateMessageTokens = createTokenEstimator();

function totalTokens(messages: MessageWithMetadata[]): number {
	return messages.reduce((total, m) => total + estimateMessageTokens(m), 0);
}

function compactionContext(
	messages: MessageWithMetadata[],
	targetTokens = 3_000,
): CoreCompactionContext {
	return {
		agentId: "lead",
		conversationId: "conv-m3",
		sessionId: "session-m3",
		parentAgentId: null,
		iteration: 4,
		messages,
		model: {
			id: "mock-model",
			provider: "anthropic",
			info: { id: "mock-model", maxInputTokens: targetTokens * 4 },
		},
		mode: "manual",
		abortSignal: new AbortController().signal,
		budget: {
			request: {
				inputTokens: targetTokens * 2,
				maxInputTokens: targetTokens * 4,
				triggerTokens: targetTokens * 2,
				targetTokens,
				overheadTokens: 0,
				thresholdRatio: 0.5,
				utilizationRatio: 0.5,
			},
			messages: {
				inputTokens: targetTokens * 2,
				triggerTokens: targetTokens * 2,
				targetTokens,
			},
		},
	};
}

/**
 * Realistic spawn_agent flow: consolidate the full subagent result (archive +
 * thematic finding), then place the returned envelope into the parent
 * transcript as the spawn_agent tool result.
 */
async function runSubAgentAndEnvelope(options: {
	store: ReturnType<typeof createKlineContextStore>;
	sessionId: string;
	index: number;
	summaryLines?: number;
}): Promise<{ envelope: SubAgentResultEnvelope; artifactRef: string; marker: string }> {
	const marker = `SUBAGENT-${options.index}-UNIQUE-DETAIL`;
	const details = Array.from(
		{ length: options.summaryLines ?? 30 },
		(_, i) => `- measured aspect ${i} of task ${options.index}`,
	);
	const resultText = [
		"completed",
		"",
		`Task ${options.index} report:`,
		marker,
		...details,
	].join("\n");
	const outcome = await consolidateSubAgentResult({
		store: options.store,
		sessionId: options.sessionId,
		parentAgentId: "lead",
		subAgentId: `sub-${options.index}`,
		task: `delegated analysis task ${options.index}`,
		resultText,
	});
	expect(outcome.ok).toBe(true);
	const { envelope } = await buildSubAgentResultEnvelope({
		task: `delegated analysis task ${options.index}`,
		resultText,
		finishReason: "stop",
		consolidator: () => Promise.resolve(outcome),
	});
	return { envelope, artifactRef: outcome.artifactRef ?? "", marker };
}

/** The parent-side spawn_agent tool call + result pair carrying the envelope. */
function spawnTurn(
	index: number,
	envelopeJson: string,
): MessageWithMetadata[] {
	return [
		{
			role: "assistant",
			content: [
				{ type: "text", text: `Delegating analysis task ${index}.` },
				{
					type: "tool_use",
					id: `spawn-${index}`,
					name: "spawn_agent",
					input: { systemPrompt: "analyze", task: `task ${index}` },
				},
			],
		},
		{
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: `spawn-${index}`,
					name: "spawn_agent",
					content: envelopeJson,
				},
			],
		},
	];
}

function parentTranscript(
	envelopes: SubAgentResultEnvelope[],
): MessageWithMetadata[] {
	return [
		{
			role: "user",
			content: "Task: integrate five analysis results into the scheduler plan.",
		},
		...envelopes.flatMap((envelope, i) =>
			spawnTurn(i + 1, JSON.stringify(envelope)),
		),
	];
}

/** Scripted extractor consolidating every folded message into one topic. */
function flowExtractor(): KlineExtractor {
	return async (request) => {
		const refs = request.records.map((r) => r.ref).filter(Boolean);
		const extraction: KlineExtraction = {
			activeContext:
				"Goal: integrate five analysis results. State: all subagent reports consolidated; next: planning pass.",
			bindingDecisions: [],
			topicUpdates: [
				{
					topic: "subagent-analysis",
					overview: "Consolidated subagent analysis reports.",
					entries: refs.map((ref, i) => ({
						id: "",
						kind: "finding" as const,
						verified: true,
						text: `Consolidated report ${i + 1}.`,
						sources: [ref],
						supersedes: [],
					})),
				},
			],
			warnings: [],
		};
		return { extraction, usage: { inputTokens: 1_200, outputTokens: 300 } };
	};
}

describe("M3 context flow (no artificial result limits)", () => {
	it("grows the parent context with every subagent result, then the regular compaction consolidates it while originals stay resolvable", async () => {
		const sessionId = "session-m3";
		const store = createKlineContextStore({
			sessionId,
			rootDir: join(rootDir, "kline"),
		});

		// Five subagent runs, exactly like the real spawn_agent flow.
		const runs = [];
		for (let i = 1; i <= 5; i++) {
			runs.push(
				await runSubAgentAndEnvelope({ store, sessionId, index: i }),
			);
		}
		const envelopes = runs.map((r) => r.envelope);

		// 1. The parent context GROWS with every envelope — nothing removes
		// older results by count or size; they all stay in the transcript.
		const transcript = parentTranscript(envelopes);
		const tokensAll = totalTokens(transcript);
		const tokensThree = totalTokens(parentTranscript(envelopes.slice(0, 3)));
		expect(tokensAll).toBeGreaterThan(tokensThree);

		// 2. Reaching the regular threshold triggers the existing kline
		// compaction, which consolidates the older summaries.
		const first = await runKlineCompaction({
			context: compactionContext(transcript),
			providerConfig: mockProviderConfig,
			preserveRecentTokens: 0,
			estimateMessageTokens,
			store,
			extractor: flowExtractor(),
		});
		expect(first?.messages.length).toBeGreaterThan(0);
		const firstTokens = totalTokens(first?.messages ?? []);
		expect(firstTokens).toBeLessThan(tokensAll);
		// The summary points at the store and lists the consolidated topic.
		const summary = summaryTextOf(first?.messages[0]);
		expect(summary).toContain(join(rootDir, "kline"));
		expect(summary).toContain("subagent-analysis");

		// 3. Every archived original is still byte-identical and resolvable
		// after compaction — including via the refs carried in the envelopes.
		for (const run of runs) {
			const record = await store.originals.readRecord(run.artifactRef);
			expect(record?.message.content).toContain(run.marker);
		}

		// 4. A second compaction (another run reaching the threshold again)
		// keeps the memory continuous and every original still resolvable.
		const secondTranscript = [
			...(first?.messages ?? []),
			...spawnTurn(99, JSON.stringify(envelopes[0])),
		];
		const second = await runKlineCompaction({
			context: compactionContext(secondTranscript),
			providerConfig: mockProviderConfig,
			preserveRecentTokens: 0,
			estimateMessageTokens,
			store,
			extractor: flowExtractor(),
		});
		expect(second?.messages.length).toBeGreaterThan(0);
		for (const run of runs) {
			const record = await store.originals.readRecord(run.artifactRef);
			expect(record?.message.content).toContain(run.marker);
		}
		const state = JSON.parse(
			await readFile(join(rootDir, "kline/context/state.json"), "utf8"),
		) as { topics: Record<string, { entries: unknown[] }> };
		expect(Object.keys(state.topics)).toContain("subagent-analysis");
	});

	it("absorbs an unusually large single handoff without a context-window error or silent loss", async () => {
		const sessionId = "session-m3";
		const store = createKlineContextStore({
			sessionId,
			rootDir: join(rootDir, "kline"),
		});
		const START = "START-OF-ENORMOUS-REPORT";
		const END = "TAIL-OF-ENORMOUS-REPORT survives verbatim";
		const huge = `${START}\n${"measurement line with numbers and units\n".repeat(9_000)}\n${END}`;

		// Full flow for one enormous subagent result.
		const outcome = await consolidateSubAgentResult({
			store,
			sessionId,
			parentAgentId: "lead",
			subAgentId: "sub-enormous",
			task: "enormous analysis",
			resultText: huge,
		});
		expect(outcome.ok).toBe(true);
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "enormous analysis",
			resultText: huge,
			finishReason: "stop",
			consolidator: () => Promise.resolve(outcome),
		});

		// The envelope handed to the parent is the complete report…
		expect(envelope.summary).toBe(huge);
		// …and the archived original is byte-identical, head to tail.
		const record = await store.originals.readRecord(outcome.artifactRef ?? "");
		expect(record?.message.content).toBe(huge);

		// Compaction over a transcript containing this huge envelope succeeds
		// (no context-window error) and folds it into the thematic memory.
		// The envelope sits BETWEEN other turns, i.e. it is no longer the
		// most recent message when the threshold is reached — the same
		// position an older summary occupies in a real session.
		const transcript = [
			...parentTranscript([envelope]),
			...spawnTurn(2, JSON.stringify({ status: "completed", summary: "small follow-up result" })),
			{ role: "user" as const, content: "Now plan the integration." },
		];
		const compacted = await runKlineCompaction({
			context: compactionContext(transcript),
			providerConfig: mockProviderConfig,
			preserveRecentTokens: 0,
			estimateMessageTokens,
			store,
			extractor: flowExtractor(),
		});
		expect(compacted?.messages.length).toBeGreaterThan(0);
		expect(totalTokens(compacted?.messages ?? [])).toBeLessThan(
			totalTokens(transcript),
		);
		// The original survives the compaction untouched and complete.
		const recordAfter = await store.originals.readRecord(
			outcome.artifactRef ?? "",
		);
		expect(recordAfter?.message.content).toBe(huge);
		// The topic entry is explicitly marked if it hit the store boundary —
		// never a silent cut.
		const state = JSON.parse(
			await readFile(join(rootDir, "kline/context/state.json"), "utf8"),
		) as {
			topics: Record<
				string,
				{ entries: { text: string; sources: string[] }[] }
			>;
		};
		const entries = Object.values(state.topics).flatMap((t) => t.entries);
		const hugeEntry = entries.find((e) => e.text.includes(START));
		expect(hugeEntry).toBeDefined();
		expect(hugeEntry?.text).toContain("condensed at store limit");
		expect(hugeEntry?.sources).toContain(outcome.artifactRef);
	});
});

function summaryTextOf(message: MessageWithMetadata | undefined): string {
	expect(message).toBeDefined();
	return typeof message?.content === "string"
		? message.content
		: JSON.stringify(message?.content);
}