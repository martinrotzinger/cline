/**
 * M2 tests: bounded subagent result envelopes (parent containment) and the
 * controlled consolidation into the shared thematic memory.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createKlineContextStore } from "../../context/kline/kline-store";
import {
	consolidateSubAgentResult,
	buildSubAgentTopicSlug,
} from "../../context/kline/subagent-consolidation";
import {
	buildSubAgentResultEnvelope,
	clampSummaryToBudget,
	DEFAULT_SUBAGENT_RESULT_MAX_TOKENS,
	envelopeStatusFromFinishReason,
	extractOpenQuestions,
	resolveSubAgentResultBudget,
} from "./subagent-result";

let rootDir: string;

beforeEach(async () => {
	rootDir = await mkdtemp(join(tmpdir(), "kline-subagent-"));
});

afterEach(async () => {
	await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const FIFTY_K_CHARS = "log line: frame dropped\n".repeat(2_300); // ≈ 50k tokens

describe("SubAgentResultEnvelope (B2/B5 containment)", () => {
	it("clamps a 50k-token result to the default 1k-token budget and flags truncation", async () => {
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "analyze camera failure",
			resultText: `completed\n${FIFTY_K_CHARS}`,
			finishReason: "stop",
			budget: resolveSubAgentResultBudget(undefined),
		});
		expect(envelope.status).toBe("completed");
		expect(envelope.summary.length).toBeLessThanOrEqual(
			DEFAULT_SUBAGENT_RESULT_MAX_TOKENS * 4,
		);
		expect(envelope.truncated).toBe(true);
		expect(JSON.stringify(envelope).length).toBeLessThan(
			DEFAULT_SUBAGENT_RESULT_MAX_TOKENS * 4 * 1.5,
		);
	});

	it("respects a custom budget and passes through short summaries verbatim", async () => {
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "t",
			resultText:
				"The capture failure is caused by concurrent bandwidth saturation.",
			finishReason: "stop",
			budget: resolveSubAgentResultBudget(64),
		});
		expect(envelope.truncated).toBe(false);
		expect(envelope.summary).toBe(
			"The capture failure is caused by concurrent bandwidth saturation.",
		);
	});

	it("maps finish reasons to envelope status", () => {
		expect(envelopeStatusFromFinishReason("stop")).toBe("completed");
		expect(envelopeStatusFromFinishReason("aborted")).toBe("failed");
		expect(envelopeStatusFromFinishReason("max-tokens")).toBe("incomplete");
		expect(envelopeStatusFromFinishReason(undefined)).toBe("incomplete");
	});

	it("collects OPEN QUESTION markers into open_questions", () => {
		const questions = extractOpenQuestions(
			"done.\nOPEN QUESTIONS: which NIC driver version?\nopen question: is 4K required?\nOPEN QUESTION: also this one",
		);
		expect(questions).toHaveLength(3);
	});

	it("never lets consolidation failure break the envelope", async () => {
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "t",
			resultText: "short result",
			finishReason: "stop",
			budget: resolveSubAgentResultBudget(100),
			consolidator: async () => {
				throw new Error("store exploded");
			},
		});
		expect(envelope.summary).toBe("short result");
		expect(envelope.warnings.join(" ")).toContain("store exploded");
	});
});

describe("consolidateSubAgentResult (B4 controlled handover)", () => {
	it("persists the full result as an artifact and consolidates a finding with a valid source ref", async () => {
		const sessionId = "session-alpha";
		const store = createKlineContextStore({
			sessionId,
			rootDir: join(rootDir, "kline"),
		});
		const parentStore = createKlineContextStore({
			sessionId,
			rootDir: join(rootDir, "kline"),
		});
		const outcome = await consolidateSubAgentResult({
			store,
			sessionId,
			parentAgentId: "lead",
			subAgentId: "sub-1",
			conversationId: "conv_sub_1",
			task: "investigate camera capture failure",
			resultText: `${FIFTY_K_CHARS}\nRoot cause: bandwidth saturation.`,
			usage: { inputTokens: 51_000, outputTokens: 900 },
			finishReason: "stop",
		});
		expect(outcome.ok).toBe(true);
		expect(outcome.artifactRef).toMatch(
			/^kline:\/\/original\/sub-1\/s\d+_\d+#L1$/,
		);
		expect(outcome.knowledgeRef).toBe(
			`kline://topic/${buildSubAgentTopicSlug("investigate camera capture failure")}`,
		);

		// Full result is durable and byte-identical.
		const record = await parentStore.originals.readRecord(
			outcome.artifactRef ?? "",
		);
		expect(typeof record?.message.content).toBe("string");
		expect(record?.message.content as string).toContain(
			"Root cause: bandwidth saturation.",
		);
		expect(record?.message.content as string).toContain("frame dropped");
		expect((record?.message.metadata as Record<string, unknown>).kind).toBe(
			"subagent_result",
		);

		// The parent's thematic index lists the subagent topic; the 50k-token
		// dump did NOT enter the thematic memory — only the capped finding.
		const topicIndex = await parentStore.thematic.readTopicIndex();
		expect(topicIndex).toContain(
			buildSubAgentTopicSlug("investigate camera capture failure"),
		);
		const state = JSON.parse(
			await readFile(join(rootDir, "kline/context/state.json"), "utf8"),
		) as { topics: Record<string, { entries: { text: string }[] }> };
		const entry = Object.values(state.topics)[0]?.entries[0];
		expect(entry?.text.length).toBeLessThanOrEqual(1_600);
	});

	it("survives a locked store (artifact persists, consolidation warns)", async () => {
		const sessionId = "session-alpha";
		const store = createKlineContextStore({
			sessionId,
			rootDir: join(rootDir, "kline"),
		});
		// Grab the thematic lock so applyExtraction must decline (busy).
		const release = await (
			store.thematic as unknown as {
				acquireLock: () => Promise<() => void>;
			}
		).acquireLock();
		try {
			const outcome = await consolidateSubAgentResult({
				store,
				sessionId,
				parentAgentId: "lead",
				subAgentId: "sub-2",
				task: "another task",
				resultText: "result while locked",
			});
			// The full result is still archived (never lost on contention).
			expect(outcome.artifactRef).toBeDefined();
			expect(outcome.ok).toBe(false);
			expect(outcome.warning).toBeDefined();
			// The envelope still carries the artifact reference.
			const { envelope } = await buildSubAgentResultEnvelope({
				task: "another task",
				resultText: "result while locked",
				finishReason: "stop",
				budget: resolveSubAgentResultBudget(100),
				consolidator: () => Promise.resolve(outcome),
			});
			expect(envelope.artifacts).toContain(outcome.artifactRef);
			expect(envelope.knowledge).toHaveLength(0);
			expect(envelope.warnings.length).toBeGreaterThan(0);
		} finally {
			release();
		}
	});

	it("serializes concurrent consolidations and keeps every artifact", async () => {
		const sessionId = "session-alpha";
		const store = createKlineContextStore({
			sessionId,
			rootDir: join(rootDir, "kline"),
		});
		const outcomes = await Promise.all(
			[1, 2, 3, 4].map((i) =>
				consolidateSubAgentResult({
					store,
					sessionId,
					parentAgentId: "lead",
					subAgentId: `sub-${i}`,
					task: `parallel task ${i}`,
					resultText: `result ${i}`,
				}),
			),
		);
		expect(outcomes.filter((o) => o.ok)).toHaveLength(4);
		const refs = outcomes.map((o) => o.artifactRef ?? "");
		const contents: unknown[] = [];
		for (const ref of refs) {
			const record = await store.originals.readRecord(ref);
			contents.push(record?.message.content);
		}
		expect(contents).toEqual(["result 1", "result 2", "result 3", "result 4"]);
	});

	it("rejects empty results without throwing", async () => {
		const store = createKlineContextStore({
			sessionId: "session-alpha",
			rootDir: join(rootDir, "kline"),
		});
		const outcome = await consolidateSubAgentResult({
			store,
			sessionId: "session-alpha",
			parentAgentId: "lead",
			subAgentId: "sub-3",
			task: "t",
			resultText: "   ",
		});
		expect(outcome.ok).toBe(false);
		expect(outcome.artifactRef).toBeUndefined();
		expect(outcome.warning).toContain("empty");
	});
});

describe("clampSummaryToBudget", () => {
	it("uses 4 chars per token and never returns an unbounded string", () => {
		expect(clampSummaryToBudget("a".repeat(10), { maxTokens: 2 })).toEqual({
			summary: expect.stringContaining("..."),
			truncated: true,
		});
		expect(clampSummaryToBudget("hello", { maxTokens: 100 })).toEqual({
			summary: "hello",
			truncated: false,
		});
		expect(clampSummaryToBudget("   x\n y  ", { maxTokens: 10 })).toEqual({
			summary: "x y",
			truncated: false,
		});
	});
});