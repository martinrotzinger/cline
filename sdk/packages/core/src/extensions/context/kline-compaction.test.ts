import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageWithMetadata } from "@cline/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreCompactionContext } from "../../types/config";
import type { ProviderConfig } from "../../types/provider-settings";
import { createTokenEstimator } from "./compaction-shared";
import { runBasicCompaction } from "./basic-compaction";
import {
	createContextCompactionPrepareTurn,
	type ContextPipelinePrepareTurnInput,
} from "./compaction";
import { runKlineCompaction } from "./kline-compaction";
import { createKlineContextStore } from "./kline/kline-store";
import type { KlineExtraction, KlineExtractor } from "./kline/types";

let rootDir: string;

// "mock" is not a real ProviderId and the injected extractor never touches the
// provider — a single cast keeps that explicit (matches existing test style).
const mockProviderConfig = {
	providerId: "mock",
	modelId: "mock",
} as unknown as ProviderConfig;

beforeEach(async () => {
	rootDir = await mkdtemp(join(tmpdir(), "kline-compaction-"));
});

afterEach(async () => {
	// Background metrics writes can land during teardown; retries absorb that.
	await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const estimateMessageTokens = createTokenEstimator();

function turn(
	index: number,
	toolOutput: string,
	answer: string,
): MessageWithMetadata[] {
	// Pad the tool output so each turn is ~1k estimated tokens: the wrapper
	// tests need transcripts that comfortably cross the auto-compaction trigger.
	const paddedOutput = `${toolOutput}\nraw module dump: ${"x".repeat(2800)}`;
	return [
		{ role: "user", content: `Turn ${index}: please inspect module-${index}` },
		{
			role: "assistant",
			content: [
				{ type: "text", text: `Inspecting module-${index}` },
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
					content: paddedOutput,
				},
			],
		},
		{ role: "assistant", content: [{ type: "text", text: answer }] },
	];
}

function longTranscript(turns: number): MessageWithMetadata[] {
	const messages: MessageWithMetadata[] = [
		{ role: "user", content: "Task: integrate the scheduler modules." },
	];
	for (let index = 0; index < turns; index += 1) {
		messages.push(
			...turn(
				index,
				`module-${index} exports scheduleFrame(); cache line size ${64 + index}; known issue #${100 + index} in the DMA path.`,
				`module-${index} reviewed; scheduler wiring for module-${index} looks correct.`,
			),
		);
	}
	return messages;
}

function compactionContext(
	messages: MessageWithMetadata[],
	targetTokens = 4_000,
): CoreCompactionContext {
	return {
		agentId: "lead",
		conversationId: "session-1",
		parentAgentId: null,
		iteration: 3,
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

/** Scripted extractor emitting a deterministic, bounded consolidation. */
function scriptedExtractor(
	overrides?: Partial<KlineExtraction>,
	onRequest?: (previousActiveContext: string | undefined) => void,
): KlineExtractor {
	let call = 0;
	return async (request) => {
		call += 1;
		onRequest?.(request.previousActiveContext);
		const ref = request.records[0]?.ref ?? "";
		return {
			extraction: {
				activeContext: `Round ${call}: integrating scheduler modules.`,
				bindingDecisions: [
					{
						text: "Binding: keep per-module review order.",
						verified: true,
						sources: [ref],
					},
				],
				topicUpdates: [
					{
						topic: "scheduler-integration",
						overview: "Integration state of scheduler modules.",
						entries: [
							{
								id: "",
								kind: "finding",
								verified: true,
								text: `Round ${call} finding with source.`,
								sources: [ref],
								supersedes: [],
							},
						],
					},
				],
				warnings: [],
				...overrides,
			},
			usage: { inputTokens: 100, outputTokens: 50 },
		};
	};
}

function totalTokens(messages: MessageWithMetadata[]): number {
	return messages.reduce((total, m) => total + estimateMessageTokens(m), 0);
}

/**
 * Metrics are appended fire-and-forget (`void ...catch(() => {})`) after the
 * compaction resolves, so tests that inspect the store on disk must wait for
 * the append to land — this also drains the pending write before teardown.
 */
async function waitForMetricsFile(subdir: string): Promise<void> {
	const path = join(rootDir, subdir, "metrics.jsonl");
	await vi.waitFor(
		() => {
			if (!existsSync(path)) {
				throw new Error(`metrics file not written yet: ${path}`);
			}
		},
		{ timeout: 5_000, interval: 20 },
	);
}

describe("runKlineCompaction", () => {
	it("folds history into a summary, archives originals, and writes topic files", async () => {
		const messages = longTranscript(6);
		const before = totalTokens(messages);
		const store = createKlineContextStore({
			sessionId: "session-1",
			rootDir: join(rootDir, "kline"),
		});
		let sawSpanOnDiskAtExtractionTime = false;
		const extractor = scriptedExtractor(undefined, () => {
			// Ordering guarantee: originals are durable BEFORE the LLM call.
			const originalDir = join(rootDir, "kline/original");
			sawSpanOnDiskAtExtractionTime =
				existsSync(originalDir) &&
				readdirSync(originalDir).some((f) => f.endsWith(".jsonl"));
		});

		const result = await runKlineCompaction({
			context: compactionContext(messages),
			providerConfig: mockProviderConfig,
			preserveRecentTokens: 0,
			estimateMessageTokens,
			store,
			extractor,
		});

		expect(result).toBeDefined();
		expect(sawSpanOnDiskAtExtractionTime).toBe(true);
		const summary = result?.messages[0];
		expect(summary).toBeDefined();
		const metadata = summary?.metadata as Record<string, unknown>;
		expect(metadata?.kind).toBe("compaction_summary");
		expect(metadata?.displayRole).toBe("system");
		const summaryText =
			typeof summary?.content === "string"
				? summary.content
				: JSON.stringify(summary?.content);
		expect(summaryText).toContain("Active Context");
		expect(summaryText).toContain("scheduler-integration");
		expect(summaryText).toContain("Binding: keep per-module review order.");
		// Compact: strictly smaller than the input transcript.
		const after = totalTokens(result?.messages ?? []);
		expect(after).toBeLessThan(before);
		// Topic store artifacts exist on disk. Metrics are appended
		// fire-and-forget, so wait for them (also drains the pending write).
		expect(
			existsSync(join(rootDir, "kline/context/topics/scheduler-integration.md")),
		).toBe(true);
		expect(existsSync(join(rootDir, "kline/context/index.md"))).toBe(true);
		await waitForMetricsFile("kline");
		expect(existsSync(join(rootDir, "kline/metrics.jsonl"))).toBe(true);
	});

	it("passes the previous active context on a second compaction and keeps growth bounded", async () => {
		const store = createKlineContextStore({
			sessionId: "session-1",
			rootDir: join(rootDir, "kline"),
		});
		const seenPrevious: (string | undefined)[] = [];
		const extractor = scriptedExtractor(undefined, (previous) =>
			seenPrevious.push(previous),
		);
		const baseOptions = {
			providerConfig: mockProviderConfig,
			preserveRecentTokens: 0,
			estimateMessageTokens,
			store,
			extractor,
		};

		const first = await runKlineCompaction({
			...baseOptions,
			context: compactionContext(longTranscript(5)),
		});
		expect(first?.messages[0]).toBeDefined();

		// Second round: projected transcript (summary + tail) + new tail turns.
		const secondInput = [
			...(first?.messages ?? []),
			...turn(90, "fresh output", "fresh answer"),
		];
		const second = await runKlineCompaction({
			...baseOptions,
			context: compactionContext(secondInput),
		});
		expect(second?.messages[0]).toBeDefined();
		expect(seenPrevious[0]).toBeUndefined();
		expect(seenPrevious[1]).toContain("Round 1");

		const firstSummaryLength = totalTokens([first?.messages[0]].filter(
			Boolean,
		) as MessageWithMetadata[]);
		const secondSummaryLength = totalTokens([second?.messages[0]].filter(
			Boolean,
		) as MessageWithMetadata[]);
		// Bounded growth: the summary must not balloon across rounds.
		expect(secondSummaryLength).toBeLessThan(firstSummaryLength * 4);
		// Drain the fire-and-forget metrics writes before teardown.
		await waitForMetricsFile("kline");
	});

	it("declines (undefined) when extraction fails or returns nothing usable", async () => {
		const messages = longTranscript(4);
		const store = createKlineContextStore({
			sessionId: "session-1",
			rootDir: join(rootDir, "kline"),
		});
		const failing: KlineExtractor = async () => {
			throw new Error("LLM unavailable");
		};
		await expect(
			runKlineCompaction({
				context: compactionContext(messages),
				providerConfig: mockProviderConfig,
				preserveRecentTokens: 0,
				estimateMessageTokens,
				store,
				extractor: failing,
			}),
		).resolves.toBeUndefined();
		// Originals were still archived despite the failure (no data loss).
		expect(existsSync(join(rootDir, "kline/original"))).toBe(true);

		const empty: KlineExtractor = async () => ({
			extraction: {
				activeContext: "",
				bindingDecisions: [],
				topicUpdates: [],
				warnings: [],
			},
		});
		await expect(
			runKlineCompaction({
				context: compactionContext(messages),
				providerConfig: mockProviderConfig,
				preserveRecentTokens: 0,
				estimateMessageTokens,
				store,
				extractor: empty,
			}),
		).resolves.toBeUndefined();
	});

	it("declines when the thematic store is locked", async () => {
		const messages = longTranscript(4);
		const store = createKlineContextStore({
			sessionId: "session-1",
			rootDir: join(rootDir, "kline"),
		});
		// Plant a fresh lock to simulate a concurrent writer.
		await mkdir(join(rootDir, "kline/context"), { recursive: true });
		await writeFile(
			join(rootDir, "kline/context/.lock"),
			JSON.stringify({ pid: 4242, ts: new Date().toISOString() }),
		);
		await expect(
			runKlineCompaction({
				context: compactionContext(messages),
				providerConfig: mockProviderConfig,
				preserveRecentTokens: 0,
				estimateMessageTokens,
				store,
				extractor: scriptedExtractor(),
			}),
		).resolves.toBeUndefined();
	});
});

describe("kline wrapper fallback", () => {
	it("falls back to basic compaction when the kline extraction fails", async () => {
		vi.doMock("@cline/llms", () => ({
			createHandlerAsync: async () => {
				throw new Error("summarizer down");
			},
		}));
		try {
			const { createContextCompactionPrepareTurn: freshFactory } = await import(
				"./compaction"
			);
			const messages = longTranscript(4);
			const targetTokens = 2_000;
			const prepareTurn = freshFactory({
				providerId: "openai-compatible",
				modelId: "custom-model",
				compaction: {
					enabled: true,
					strategy: "kline",
					kline: { rootDir: join(rootDir, "kline-fallback") },
				},
			});
			const input: ContextPipelinePrepareTurnInput = {
				agentId: "lead",
				conversationId: "session-1",
				parentAgentId: null,
				iteration: 1,
				abortSignal: new AbortController().signal,
				systemPrompt: "sys",
				tools: [],
				messages,
				apiMessages: messages,
				model: {
					id: "custom-model",
					provider: "openai-compatible",
					info: { id: "custom-model", maxInputTokens: targetTokens },
				},
			};
			const result = await prepareTurn?.(input);
			// The kline extraction failed; basic compaction still produced a result.
			expect(result?.messages).toBeDefined();
			expect(result?.messages.length).toBeGreaterThan(0);
			const firstMetadata = result?.messages[0]?.metadata as
				| Record<string, unknown>
				| undefined;
			expect(firstMetadata?.kind).toBe("compaction");
		} finally {
			vi.doUnmock("@cline/llms");
			vi.resetModules();
		}
	});

	it("produces a smaller active context than basic compaction for the same budget (benchmark core)", async () => {
		const messages = longTranscript(8);
		const targetTokens = 3_000;

		const basic = runBasicCompaction({
			context: compactionContext(messages, targetTokens),
			estimateMessageTokens,
		});
		const store = createKlineContextStore({
			sessionId: "session-1",
			rootDir: join(rootDir, "kline-bench"),
		});
		const kline = await runKlineCompaction({
			context: compactionContext(messages, targetTokens),
			providerConfig: mockProviderConfig,
			preserveRecentTokens: 0,
			estimateMessageTokens,
			store,
			extractor: scriptedExtractor(),
		});

		expect(basic?.messages).toBeDefined();
		expect(kline?.messages).toBeDefined();
		const basicTokens = totalTokens(basic?.messages ?? []);
		const klineTokens = totalTokens(kline?.messages ?? []);
		expect(klineTokens).toBeLessThan(basicTokens);
		// Drain the fire-and-forget metrics write before teardown.
		await waitForMetricsFile("kline-bench");
	});
});
