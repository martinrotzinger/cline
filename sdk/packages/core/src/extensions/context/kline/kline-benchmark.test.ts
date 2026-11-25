/**
 * A3 benchmark: classic (basic) compaction vs. kline compaction on an
 * identical, deterministic transcript — no LLM (scripted extractor with fixed
 * usage). Run with:
 *
 *   cd sdk/packages/core && bun vitest run src/extensions/context/kline/kline-benchmark.test.ts
 *
 * Writes a machine-readable result to /tmp/kline-benchmark-result.json and
 * asserts the core efficiency claims so regressions fail the suite. All token
 * numbers are ESTIMATES (createTokenEstimator, CHARS_PER_TOKEN=4) except the
 * extractor usage, which is the recorded mock call cost; file sizes are exact
 * bytes.
 */

import { readdirSync, statSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageWithMetadata } from "@cline/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CoreCompactionContext } from "../../../types/config";
import type { ProviderConfig } from "../../../types/provider-settings";
import { createTokenEstimator } from "../compaction-shared";
import { runBasicCompaction } from "../basic-compaction";
import { runKlineCompaction } from "../kline-compaction";
import { createKlineContextStore } from "./kline-store";
import type { KlineExtraction, KlineExtractor } from "./types";

let rootDir: string;

beforeEach(async () => {
	rootDir = await mkdtemp(join(tmpdir(), "kline-benchmark-"));
});

afterEach(async () => {
	await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const mockProviderConfig = {
	providerId: "mock",
	modelId: "mock",
} as unknown as ProviderConfig;

const estimateMessageTokens = createTokenEstimator();
const CHARS_PER_TOKEN = 4;

function turn(index: number): MessageWithMetadata[] {
	const toolOutput = `module-${index} sources:\n${"export function fn() {}\n".repeat(60)}\nanalysis dump: ${"x".repeat(2600)}`;
	return [
		{ role: "user", content: `Turn ${index}: inspect module-${index} and report.` },
		{
			role: "assistant",
			content: [
				{ type: "text", text: `Inspecting module-${index}.` },
				{
					type: "tool_use",
					id: `tool-${index}`,
					name: "read_files",
					input: { paths: [`/src/module-${index}.ts`] },
				},
			],
		},
		{
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: `tool-${index}`,
					name: "read_files",
					content: toolOutput,
				},
			],
		},
		{
			role: "assistant",
			content: [
				{
					type: "text",
					text: `module-${index}: scheduler wiring correct; decision recorded: keep per-module review order for module-${index}.`,
				},
			],
		},
	];
}

function benchmarkTranscript(turns: number): MessageWithMetadata[] {
	return [
		{
			role: "user",
			content:
				"Task: integrate the scheduler modules. Decide the review order, then verify each module.",
		},
		...Array.from({ length: turns }, (_, i) => turn(i + 1)).flat(),
	];
}

function compactionContext(
	messages: MessageWithMetadata[],
	targetTokens = 4_000,
): CoreCompactionContext {
	return {
		agentId: "lead",
		conversationId: "conv-bench",
		sessionId: "session-bench",
		parentAgentId: null,
		iteration: 2,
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

/** Fixed-cost extractor: identical output shape and usage for the benchmark. */
function makeExtractor(): {
	extractor: KlineExtractor;
	calls: { inputTokens: number; outputTokens: number }[];
} {
	const calls: { inputTokens: number; outputTokens: number }[] = [];
	const extractor: KlineExtractor = async (request) => {
		const usage = {
			inputTokens: 1_800 + request.foldedMessages.length * 90,
			outputTokens: 320,
		};
		calls.push(usage);
		const firstRef = request.records[0]?.ref ?? "";
		const extraction: KlineExtraction = {
			activeContext:
				"Goal: integrate the scheduler modules. State: modules 1-5 verified, review order fixed. Next: final integration pass.",
			bindingDecisions: [
				{
					text: "Binding: keep per-module review order (1→5).",
					verified: true,
					sources: [firstRef],
				},
			],
			topicUpdates: [
				{
					topic: "scheduler-integration",
					overview: "Verification results for scheduler modules 1-5.",
					entries: Array.from({ length: 5 }, (_, i) => ({
						id: "",
						kind: "test-result" as const,
						verified: true,
						text: `module-${i + 1}: scheduler wiring correct.`,
						sources: [firstRef],
						supersedes: [],
					})),
				},
			],
			warnings: [],
		};
		return { extraction, usage };
	};
	return { extractor, calls };
}

function totalTokens(messages: MessageWithMetadata[]): number {
	return messages.reduce((total, m) => total + estimateMessageTokens(m), 0);
}

async function directoryBytes(dir: string): Promise<number> {
	let bytes = 0;
	for (const entry of readdirSync(dir, { recursive: true })) {
		const full = join(dir, entry as string);
		try {
			bytes += statSync(full).size;
		} catch {
			// raced file, ignore
		}
	}
	return bytes;
}

describe("kline vs basic compaction benchmark (A3)", () => {
	it("measures context, memory, consolidation and retrieval cost", async () => {
		const messages = benchmarkTranscript(12);
		const tokensBefore = totalTokens(messages);
		const transcriptChars = JSON.stringify(messages).length;

		// --- basic compaction (previous behavior) ---
		const basic = await runBasicCompaction({
			context: compactionContext(messages),
			estimateMessageTokens,
		});

		// --- kline compaction (new architecture) ---
		const { extractor, calls } = makeExtractor();
		const store = createKlineContextStore({
			sessionId: "session-bench",
			rootDir: join(rootDir, "kline"),
		});
		const kline = await runKlineCompaction({
			context: compactionContext(messages),
			providerConfig: mockProviderConfig,
			preserveRecentTokens: 0,
			estimateMessageTokens,
			store,
			extractor,
		});

		expect(basic?.messages.length).toBeGreaterThan(0);
		expect(kline?.messages.length).toBeGreaterThan(0);

		const basicTokens = totalTokens(basic?.messages ?? []);
		const klineTokens = totalTokens(kline?.messages ?? []);

		// Retrieval cost estimate: topic index + one topic file the model
		// would read to recover details (chars / CHARS_PER_TOKEN).
		const topicIndexPath = join(rootDir, "kline", "context", "index.md");
		const topicFilePath = join(
			rootDir,
			"kline",
			"context",
			"topics",
			"scheduler-integration.md",
		);
		const topicIndexChars = (await readFile(topicIndexPath, "utf8")).length;
		const topicFileChars = (await readFile(topicFilePath, "utf8")).length;
		const retrievalTokensEstimate = Math.round(
			(topicIndexChars + topicFileChars) / CHARS_PER_TOKEN,
		);

		const consolidationCalls = calls.reduce(
			(acc, c) => ({
				inputTokens: acc.inputTokens + c.inputTokens,
				outputTokens: acc.outputTokens + c.outputTokens,
			}),
			{ inputTokens: 0, outputTokens: 0 },
		);
		const memoryBytes = await directoryBytes(join(rootDir, "kline"));

		const result = {
			scenario: {
				transcriptMessages: messages.length,
				transcriptChars,
				tokensBefore,
				estimator: `chars/${CHARS_PER_TOKEN} (estimate)`,
			},
			basic: {
				tokensAfter: basicTokens,
				reductionPercent: Math.round((1 - basicTokens / tokensBefore) * 100),
				persistentMemoryBytes: 0,
				extraModelCalls: 0,
			},
			kline: {
				tokensAfter: klineTokens,
				reductionPercent: Math.round((1 - klineTokens / tokensBefore) * 100),
				topicIndexCharsInActiveContext: topicIndexChars,
				persistentMemoryBytes: memoryBytes,
				consolidation: {
					extraModelCalls: calls.length,
					tokensIn: consolidationCalls.inputTokens,
					tokensOut: consolidationCalls.outputTokens,
					measured: "scripted fixed usage (deterministic mock)",
				},
				retrieval: {
					extraModelCalls: 0,
					tokensEstimate: retrievalTokensEstimate,
					measured: "chars/4 estimate of one index + one topic file read",
				},
			},
			comparison: {
				activeContextSavedTokens: basicTokens - klineTokens,
				activeContextSavedPercent: Math.round(
					(1 - klineTokens / basicTokens) * 100,
				),
				klineExtraOverheadTokens:
					consolidationCalls.inputTokens +
					consolidationCalls.outputTokens +
					retrievalTokensEstimate,
			},
		};

		// Machine-readable output for the acceptance report.
		const { writeFile } = await import("node:fs/promises");
		await writeFile(
			"/tmp/kline-benchmark-result.json",
			`${JSON.stringify(result, null, 2)}\n`,
			"utf8",
		);
		console.info(
			"kline benchmark result written to /tmp/kline-benchmark-result.json",
		);
		console.info(JSON.stringify(result, null, 2));

		// Core efficiency claims (keep the suite honest).
		expect(result.kline.tokensAfter).toBeLessThan(result.basic.tokensAfter);
		expect(result.kline.reductionPercent).toBeGreaterThan(
			result.basic.reductionPercent,
		);
		// The consolidation overhead is bounded and smaller than the folded
		// transcript itself.
		expect(result.kline.consolidation.tokensIn).toBeLessThan(tokensBefore);
		// Binding decisions survive (no silent loss of binding choices).
		const klineSummaryText = JSON.stringify(kline?.messages[0]);
		expect(klineSummaryText).toContain("Binding: keep per-module review order");
	}, 30_000);
});