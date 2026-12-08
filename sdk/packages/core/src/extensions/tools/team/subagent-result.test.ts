/**
 * M3 tests: no artificial result limits — summarize, don't truncate.
 *
 * The envelope carries the subagent's complete self-authored report (no
 * token budget anywhere in the pipeline), every non-inlined detail stays
 * recoverable through persistent references, and the store's only remaining
 * text boundary is explicitly marked (never silent).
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
import { KLINE_LIMITS } from "../../context/kline/thematic-store";
import {
	buildSubAgentResultEnvelope,
	envelopeStatusFromFinishReason,
	extractOpenQuestions,
	parseCompletionClaim,
	subagentRunTruncated,
} from "./subagent-result";

let rootDir: string;

beforeEach(async () => {
	rootDir = await mkdtemp(join(tmpdir(), "kline-subagent-"));
});

afterEach(async () => {
	await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const FIFTY_K_CHARS = `log line: frame dropped\n`.repeat(2_300); // ≈ 12.5k tokens

describe("SubAgentResultEnvelope (M3: no artificial limits)", () => {
	it("returns an extensive subagent summary verbatim — never clamped", async () => {
		const resultText = `completed\n${FIFTY_K_CHARS}\nRoot cause: bandwidth saturation.`;
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "analyze camera failure",
			resultText,
			finishReason: "stop",
		});
		expect(envelope.status).toBe("completed");
		// The complete report crosses the parent boundary — no "..." and no
		// budget-derived length ceiling anywhere.
		expect(envelope.summary).toBe(resultText);
		expect(envelope.summary).toContain("Root cause: bandwidth saturation.");
		expect(envelope.truncated).toBe(false);
	});

	it("preserves the report's structure (no whitespace collapse)", async () => {
		const report = [
			"completed",
			"",
			"## Findings",
			"- capture queue stalls at 4K",
			"- per-NIC queues restore throughput",
			"",
			"OPEN QUESTIONS: which NIC driver version?",
		].join("\n");
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "t",
			resultText: report,
			finishReason: "stop",
		});
		expect(envelope.summary).toBe(report);
		expect(envelope.summary).toContain("## Findings");
		expect(envelope.open_questions).toEqual(["which NIC driver version?"]);
	});

	it("flags truncation only when the subagent's own run was cut off", async () => {
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "t",
			resultText: "partial report",
			finishReason: "max-tokens",
		});
		// Fact about the run, never an artifact of our post-processing.
		expect(envelope.truncated).toBe(true);
		expect(envelope.summary).toBe("partial report");
		expect(subagentRunTruncated("max-tokens")).toBe(true);
		expect(subagentRunTruncated("stop")).toBe(false);
		expect(subagentRunTruncated(undefined)).toBe(false);
	});

	it("maps the runtime's finish reasons to run status", () => {
		// M7.2: the runtime's AgentFinishReason vocabulary, not the provider's.
		// A normal finish must read as success; a limit must not.
		expect(envelopeStatusFromFinishReason("completed")).toBe("completed");
		expect(envelopeStatusFromFinishReason("max_iterations")).toBe(
			"incomplete",
		);
		expect(envelopeStatusFromFinishReason("mistake_limit")).toBe(
			"incomplete",
		);
		expect(envelopeStatusFromFinishReason("aborted")).toBe("failed");
		expect(envelopeStatusFromFinishReason("error")).toBe("failed");
	});

	it("keeps the conservative reading for raw provider finish reasons", () => {
		// Callers that still hand in a model-level reason must not have it read
		// as success, and must not lose the old interpretation either.
		expect(envelopeStatusFromFinishReason("stop")).toBe("completed");
		expect(envelopeStatusFromFinishReason("max-tokens")).toBe("incomplete");
		expect(envelopeStatusFromFinishReason("tool-calls")).toBe("incomplete");
		expect(envelopeStatusFromFinishReason("content-filter")).toBe("failed");
		expect(envelopeStatusFromFinishReason(undefined)).toBe("incomplete");
		// Unknown vocabulary is not evidence of success.
		expect(envelopeStatusFromFinishReason("something-new")).toBe(
			"incomplete",
		);
	});

	it("collects every OPEN QUESTION marker, uncut", () => {
		const questions = extractOpenQuestions(
			Array.from(
				{ length: 8 },
				(_, i) => `OPEN QUESTION: question ${i} ${"detail ".repeat(120)}`,
			).join("\n"),
		);
		expect(questions).toHaveLength(8);
		expect(questions[7]).toContain("question 7");
	});

	it("never lets consolidation failure break the envelope", async () => {
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "t",
			resultText: "short result",
			finishReason: "stop",
			consolidator: async () => {
				throw new Error("store exploded");
			},
		});
		expect(envelope.summary).toBe("short result");
		expect(envelope.warnings.join(" ")).toContain("store exploded");
	});
});

describe("consolidateSubAgentResult (M3: preserve the details)", () => {
	it("keeps the full result byte-identical and consolidates the complete summary", async () => {
		const sessionId = "session-alpha";
		const store = createKlineContextStore({
			sessionId,
			rootDir: join(rootDir, "kline"),
		});
		const parentStore = createKlineContextStore({
			sessionId,
			rootDir: join(rootDir, "kline"),
		});
		// A large but structured summary — bigger than the old 1.5k entry cap,
		// well inside the store boundary — must survive consolidation uncut.
		const summary = [
			"completed",
			"",
			"## Findings",
			...Array.from(
				{ length: 60 },
				(_, i) => `- finding ${i}: ${"measured detail ".repeat(8)}`,
			),
			"",
			"Root cause: bandwidth saturation.",
		].join("\n");
		const outcome = await consolidateSubAgentResult({
			store,
			sessionId,
			parentAgentId: "lead",
			subAgentId: "sub-1",
			conversationId: "conv_sub_1",
			task: "investigate camera capture failure",
			resultText: summary,
			usage: { inputTokens: 9_000, outputTokens: 900 },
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
		expect(record?.message.content).toBe(summary);

		// The consolidated entry carries the COMPLETE summary (no 1.5k cap)
		// plus an explicit pointer to the archived full result.
		const state = JSON.parse(
			await readFile(join(rootDir, "kline/context/state.json"), "utf8"),
		) as { topics: Record<string, { entries: { text: string }[] }> };
		const entry = Object.values(state.topics)[0]?.entries[0];
		expect(entry?.text).toContain("Root cause: bandwidth saturation.");
		expect(entry?.text).toContain("finding 59");
		expect(entry?.text).toContain(
			`[Full archived result: ${outcome.artifactRef}]`,
		);
		expect(entry?.text.length).toBeGreaterThan(3_000);
		expect(entry?.text.length).toBeLessThanOrEqual(
			KLINE_LIMITS.maxEntryTextChars,
		);
	});

	it("handles an unusually large result without silent loss", async () => {
		const sessionId = "session-beta";
		const store = createKlineContextStore({
			sessionId,
			rootDir: join(rootDir, "kline"),
		});
		const START = "START-OF-HUGE-REPORT";
		const END = "END-OF-HUGE-REPORT tail detail survives";
		const huge = `${START}\n${"analysis line with measurements\n".repeat(4_000)}\n${END}`;
		const outcome = await consolidateSubAgentResult({
			store,
			sessionId,
			parentAgentId: "lead",
			subAgentId: "sub-huge",
			task: "massive analysis",
			resultText: huge,
		});
		expect(outcome.ok).toBe(true);

		// The envelope carries the complete report…
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "massive analysis",
			resultText: huge,
			finishReason: "stop",
			consolidator: () => Promise.resolve(outcome),
		});
		expect(envelope.summary).toBe(huge);
		expect(envelope.artifacts).toContain(outcome.artifactRef);

		// …the archived original is byte-identical (start AND end present)…
		const record = await store.originals.readRecord(outcome.artifactRef ?? "");
		expect(record?.message.content).toBe(huge);

		// …and the store's text boundary, if it applies, is explicit — never a
		// silent cut. The entry keeps the head plus the condensed marker.
		const state = JSON.parse(
			await readFile(join(rootDir, "kline/context/state.json"), "utf8"),
		) as {
			topics: Record<
				string,
				{ entries: { text: string; sources: string[] }[] }
			>;
		};
		const entry = Object.values(state.topics)[0]?.entries[0];
		expect(entry?.text).toContain(START);
		expect(entry?.text).toContain("condensed at store limit");
		// Source ref on the entry still resolves to the full text.
		expect(entry?.sources).toContain(outcome.artifactRef);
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
/**
 * M7.2: `status` (technical run outcome) and `completion` (self-declared task
 * completion) are separate facts. Before this change every normally finished
 * run was reported as `incomplete` because the mapper was written against the
 * provider's finish-reason vocabulary instead of the runtime's.
 */
describe("SubAgentResultEnvelope status semantics (M7.2)", () => {
	it("reports a normally finished worker as completed", async () => {
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "investigate",
			resultText: "completed\nRoot cause found.",
			finishReason: "completed",
		});
		expect(envelope.status).toBe("completed");
		expect(envelope.completion).toBe("completed");
		expect(envelope.truncated).toBe(false);
		expect(envelope.warnings).toEqual([]);
	});

	it("keeps open questions without degrading the run status", async () => {
		// A finished run may legitimately leave follow-ups; that is a fact about
		// the task, not evidence that the run was cut off.
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "investigate",
			resultText: [
				"completed",
				"Found the cause.",
				"OPEN QUESTIONS: which driver version is deployed?",
			].join("\n"),
			finishReason: "completed",
		});
		expect(envelope.status).toBe("completed");
		expect(envelope.completion).toBe("completed");
		expect(envelope.hasOpenQuestions).toBe(true);
		expect(envelope.open_questions).toEqual([
			"which driver version is deployed?",
		]);
	});

	it("reports a partially done task as a completed run with partial completion", async () => {
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "migrate two modules",
			resultText: [
				"partial — module A migrated, module B blocked",
				"OPEN QUESTION: is module B still owned by another team?",
			].join("\n"),
			finishReason: "completed",
		});
		// The run itself ended cleanly...
		expect(envelope.status).toBe("completed");
		// ...but the task is not done, and the parent is told so explicitly.
		expect(envelope.completion).toBe("partial");
		expect(envelope.hasOpenQuestions).toBe(true);
		expect(envelope.warnings.join(" ")).toContain("reports its task as partial");
	});

	it("reports a cancelled run as failed regardless of the report", async () => {
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "long job",
			resultText: "completed\nI was almost done.",
			finishReason: "aborted",
		});
		expect(envelope.status).toBe("failed");
		// A worker cannot talk itself into success after cancellation.
		expect(envelope.warnings.join(" ")).toContain("stopped by the runtime");
	});

	it("reports a technical error as failed", async () => {
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "job",
			resultText: "failed\nProvider rejected the request.",
			finishReason: "error",
		});
		expect(envelope.status).toBe("failed");
		expect(envelope.completion).toBe("failed");
	});

	it("reports a limit-stopped run as incomplete and flags the cut-off", async () => {
		const { envelope } = await buildSubAgentResultEnvelope({
			task: "job",
			resultText: "completed\nReport body.",
			finishReason: "max-tokens",
		});
		expect(envelope.status).toBe("incomplete");
		expect(envelope.truncated).toBe(true);
	});

	it("parses every completion claim the contract allows", () => {
		expect(parseCompletionClaim("completed\nrest")).toBe("completed");
		expect(parseCompletionClaim("**completed** — done")).toBe("completed");
		expect(parseCompletionClaim("Complete: all tests pass")).toBe(
			"completed",
		);
		expect(parseCompletionClaim("partial — half done")).toBe("partial");
		expect(parseCompletionClaim("Partially completed the refactor")).toBe(
			"partial",
		);
		expect(parseCompletionClaim("incomplete — blocked")).toBe("incomplete");
		expect(parseCompletionClaim("failed: could not build")).toBe("failed");
		// Not stated is not a claim in either direction.
		expect(parseCompletionClaim("## Findings\n...")).toBeUndefined();
		expect(parseCompletionClaim("   ")).toBeUndefined();
	});
});
