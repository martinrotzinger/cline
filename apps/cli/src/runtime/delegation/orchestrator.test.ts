import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type GlobalDelegationMode,
	setDelegationModeGlobally,
} from "@cline/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createDelegationTurnComposer,
	type DelegationTurnPlan,
} from "./orchestrator";
import {
	DelegationPipelineAbortedError,
	type DelegationWorkerPipeline,
} from "./worker-pipeline";

// ---------------------------------------------------------------------------
// Mirrors sdk/packages/core/src/services/global-settings.test.ts: each test
// points CLINE_GLOBAL_SETTINGS_PATH at a temp file so routing is driven by the
// REAL persisted settings (readDelegationModeGlobally) — proving both the
// per-turn read and the restart-restoration semantics.
// ---------------------------------------------------------------------------

const previousGlobalSettingsPath = process.env.CLINE_GLOBAL_SETTINGS_PATH;
let tempRoot: string | undefined;

function makePipeline(overrides: Partial<DelegationWorkerPipeline> = {}) {
	return Object.assign(
		{
			spawnWorker: vi.fn<DelegationWorkerPipeline["spawnWorker"]>(async () => ({
				workerText: "WORKER ENVELOPE RESULT",
				packageId: "pkg-42",
				finishReason: "completed",
			})),
			reuseWorker: vi.fn<DelegationWorkerPipeline["reuseWorker"]>(async () => ({
				workerText: "EXISTING WORKER ANSWER",
				subAgentId: "w-live",
				timedOut: false,
			})),
			listLiveWorkerIds: vi.fn<DelegationWorkerPipeline["listLiveWorkerIds"]>(
				async () => [],
			),
		},
		overrides,
	);
}

function makeComposer(pipeline: DelegationWorkerPipeline) {
	return createDelegationTurnComposer({
		sessionRuntime: {
			getActiveSessionId: () => "sess-1",
			listSubAgents: async () => [],
			spawnDelegatedWorker: async () => ({
				spawned: false as const,
				reason: "unavailable" as const,
			}),
			sendToSubAgent: async () => ({ delivered: false }),
			readSubAgentConversation: async () => [],
		},
		pipeline,
	});
}

async function setMode(mode: GlobalDelegationMode): Promise<void> {
	setDelegationModeGlobally(mode);
}

beforeEach(async () => {
	tempRoot = await mkdtemp(join(tmpdir(), "cli-delegation-orchestrator-"));
	process.env.CLINE_GLOBAL_SETTINGS_PATH = join(
		tempRoot,
		"global-settings.json",
	);
});

afterEach(async () => {
	if (previousGlobalSettingsPath === undefined) {
		delete process.env.CLINE_GLOBAL_SETTINGS_PATH;
	} else {
		process.env.CLINE_GLOBAL_SETTINGS_PATH = previousGlobalSettingsPath;
	}
	if (tempRoot) {
		await rm(tempRoot, { recursive: true, force: true });
		tempRoot = undefined;
	}
});
describe("createDelegationTurnComposer — mode off", () => {
	it("returns unchanged without touching the pipeline (byte-identical turn)", async () => {
		await setMode("off");
		const pipeline = makePipeline();
		const composer = makeComposer(pipeline);
		const plan: DelegationTurnPlan = await composer.compose({
			userText: "implement the parser module",
		});
		expect(plan).toEqual({ kind: "unchanged" });
		expect(pipeline.spawnWorker).not.toHaveBeenCalled();
		expect(pipeline.listLiveWorkerIds).not.toHaveBeenCalled();
	});
});

describe("createDelegationTurnComposer — mode auto", () => {
	it("keeps orchestration passive but injects the delegation guidance once", async () => {
		await setMode("auto");
		const pipeline = makePipeline();
		const composer = makeComposer(pipeline);
		const first = await composer.compose({
			userText: "research the kline strategy and summarize the tradeoffs",
		});
		expect(first).toEqual({ kind: "prompt", prompt: expect.any(String) });
		if (first.kind !== "prompt") return;
		expect(first.prompt).toContain("[delegation:auto]");
		expect(first.prompt).toContain("spawn_agent");
		expect(first.prompt.endsWith("summarize the tradeoffs")).toBe(true);
		// Standing policy: injected once per activation, not on every turn.
		const second = await composer.compose({
			userText: "another task entirely",
		});
		expect(second).toEqual({ kind: "unchanged" });
		expect(pipeline.spawnWorker).not.toHaveBeenCalled();
	});
});

describe("createDelegationTurnComposer — mode always", () => {
	it("delegates a work task without any spawn_agent mention and composes the result turn", async () => {
		await setMode("always");
		const pipeline = makePipeline();
		const composer = makeComposer(pipeline);
		const status = vi.fn();
		const plan = await composer.compose({
			userText: "Fix the login redirect bug and cover it with tests",
			onStatus: status,
		});
		expect(pipeline.spawnWorker).toHaveBeenCalledOnce();
		expect(pipeline.spawnWorker).toHaveBeenCalledWith({
			task: "Fix the login redirect bug and cover it with tests",
			signal: expect.any(AbortSignal),
		});
		expect(pipeline.reuseWorker).not.toHaveBeenCalled();
		expect(plan.kind).toBe("prompt");
		if (plan.kind !== "prompt") return;
		expect(plan.prompt).toContain("[DELEGATED EXECUTION]");
		expect(plan.prompt).toContain(
			"Fix the login redirect bug and cover it with tests",
		);
		expect(plan.prompt).toContain("WORKER ENVELOPE RESULT");
		// Context package handoff: the package id from context preparation
		// flows into the composed turn (worker-start provenance).
		expect(plan.prompt).toContain("pkg-42");
		expect(status).toHaveBeenCalled();
	});

	it("does NOT spawn an agent for a simple clarifying question", async () => {
		await setMode("always");
		const pipeline = makePipeline();
		const composer = makeComposer(pipeline);
		const plan = await composer.compose({
			userText: "what does that setting do?",
		});
		expect(pipeline.spawnWorker).not.toHaveBeenCalled();
		expect(plan.kind).toBe("prompt");
		if (plan.kind !== "prompt") return;
		expect(plan.prompt).toContain("[delegation:always]");
		expect(plan.prompt.endsWith("what does that setting do?")).toBe(true);
	});

	// M7.1 regression: a runtime whose spawn service is unavailable (or that
	// never gained one) must NOT look like a successful delegation. The REAL
	// CLI worker pipeline is used here — no injected stub — so this covers the
	// exact `spawned: false, reason: "unavailable"` mapping.
	it("never presents an unavailable worker as a delegated result", async () => {
		await setMode("always");
		const composer = createDelegationTurnComposer({
			sessionRuntime: {
				getActiveSessionId: () => "sess-1",
				listSubAgents: async () => [],
				spawnDelegatedWorker: async () => ({
					spawned: false as const,
					reason: "unavailable" as const,
				}),
				sendToSubAgent: async () => ({ delivered: false }),
				readSubAgentConversation: async () => [],
			},
		});
		const status = vi.fn();
		const plan = await composer.compose({
			userText: "Fix the flaky checkout test",
			onStatus: status,
		});

		expect(plan.kind).toBe("prompt");
		if (plan.kind !== "prompt") return;
		// No synthesized worker result: the composed envelope (the only place
		// a delegation is presented as executed) is absent, and the request
		// carries the partial-change caution instead of a clean slate.
		expect(plan.prompt).not.toContain("<worker_result>");
		expect(plan.prompt).not.toContain("mode=always — this request was routed");
		expect(plan.prompt).toContain("may have made partial changes");
		// The raw request still runs, and the downgrade is visible.
		expect(plan.prompt).toContain("Fix the flaky checkout test");
		expect(status).toHaveBeenCalledWith(
			expect.stringContaining("handling directly"),
		);
	});
});

describe("createDelegationTurnComposer — worker reuse and failure fallback", () => {
	it("reuses the live worker on a follow-up and never spawns a second agent", async () => {
		await setMode("always");
		const pipeline = makePipeline();
		// Submission 1: no live worker → one spawn.
		pipeline.listLiveWorkerIds.mockResolvedValueOnce([]);
		const composer = makeComposer(pipeline);
		await composer.compose({ userText: "Implement the exporter feature" });
		// Submission 2: the worker from submission 1 is still live → reuse.
		// The follow-up must be task-shaped to pass the conservative L3 gate
		// (ambiguous text stays with the main agent by design).
		pipeline.listLiveWorkerIds.mockResolvedValueOnce(["w-live"]);
		const second = await composer.compose({
			userText: "now also fix the error paths in the exporter",
		});
		expect(pipeline.spawnWorker).toHaveBeenCalledOnce();
		expect(pipeline.reuseWorker).toHaveBeenCalledOnce();
		expect(pipeline.reuseWorker).toHaveBeenCalledWith({
			subAgentId: "w-live",
			task: "now also fix the error paths in the exporter",
			signal: expect.any(AbortSignal),
		});
		expect(second.kind).toBe("prompt");
		if (second.kind !== "prompt") return;
		expect(second.prompt).toContain("EXISTING WORKER ANSWER");
	});

	it("falls back to a direct turn after exactly one failed spawn attempt", async () => {
		await setMode("always");
		const pipeline = makePipeline({
			spawnWorker: vi
				.fn()
				.mockRejectedValue(new Error("worker pipeline failed: boom")),
		});
		const composer = makeComposer(pipeline);
		const plan = await composer.compose({
			userText: "Fix the flaky checkout test",
		});
		expect(pipeline.spawnWorker).toHaveBeenCalledOnce(); // no retry loop
		expect(plan.kind).toBe("prompt");
		if (plan.kind !== "prompt") return;
		expect(plan.prompt).toContain("Fix the flaky checkout test");
		// No composed worker-result block (the fallback turn carries the raw
		// request; the always-addendum merely *describes* the
		// [DELEGATED EXECUTION] marker, so assert on the result envelope).
		expect(plan.prompt).not.toContain("<worker_result>");
		expect(plan.prompt).not.toContain("WORKER ENVELOPE RESULT");
		// A worker already ran: the fallback warns about possible partial
		// changes so the direct turn inspects instead of blindly repeating
		// non-idempotent actions.
		expect(plan.prompt).toContain("may have made partial changes");
	});

	it("starts ONE fresh worker when the live worker no longer accepts the follow-up", async () => {
		await setMode("always");
		const pipeline = makePipeline({
			listLiveWorkerIds: vi.fn(async () => ["w-stale"]),
			reuseWorker: vi.fn(async (): Promise<never> => {
				throw new Error("Worker w-stale is no longer accepting messages.");
			}),
		});
		const composer = makeComposer(pipeline);
		const plan = await composer.compose({
			userText: "now also cover the error paths",
		});
		// Continuity is best-effort: the failed hand-off escalates to a
		// single fresh spawn through the full pipeline — never to an inline
		// redo and never to a spawn retry loop.
		expect(pipeline.reuseWorker).toHaveBeenCalledOnce();
		expect(pipeline.spawnWorker).toHaveBeenCalledOnce();
		expect(plan.kind).toBe("prompt");
		if (plan.kind !== "prompt") return;
		expect(plan.prompt).toContain("[DELEGATED EXECUTION]");
		expect(plan.prompt).toContain("<worker_result>");
		expect(plan.prompt).toContain("now also cover the error paths");
		expect(plan.prompt).not.toContain("may have made partial changes");
	});

	it("reports an aborted turn when the pipeline is aborted", async () => {
		await setMode("always");
		const pipeline = makePipeline({
			spawnWorker: vi
				.fn()
				.mockRejectedValue(new DelegationPipelineAbortedError()),
		});
		const composer = makeComposer(pipeline);
		const plan = await composer.compose({ userText: "Fix the flaky test" });
		expect(plan).toEqual({ kind: "aborted" });
	});

	it("never routes deferred deliveries, slash syntax, or image turns", async () => {
		await setMode("always");
		const pipeline = makePipeline();
		const composer = makeComposer(pipeline);
		expect(
			await composer.compose({
				userText: "implement the parser",
				delivery: "steer",
			}),
		).toEqual({ kind: "unchanged" });
		expect(
			await composer.compose({ userText: "/not-a-command do things" }),
		).toEqual({ kind: "unchanged" });
		const imagePlan = await composer.compose({
			userText: "implement the parser from this screenshot",
			hasImageAttachments: true,
		});
		expect(pipeline.spawnWorker).not.toHaveBeenCalled();
		expect(imagePlan.kind).toBe("prompt");
		if (imagePlan.kind !== "prompt") return;
		expect(imagePlan.prompt).toContain("[delegation:always]");
	});
});

/**
 * M7.2: the main agent composes its answer from `<worker_result>`, so the
 * envelope's status must arrive there verbatim. A worker that finished normally
 * must read as `completed`; a partial or failed task must stay visible.
 */
describe("worker result envelope reaches the main agent intact (M7.2)", () => {
	const composeWithEnvelope = async (status: string) => {
		const envelope = {
			status,
			completion: status === "completed" ? "partial" : status,
			summary: "findings…",
			artifacts: [],
			knowledge: [],
			open_questions: ["is the migration finished?"],
			hasOpenQuestions: true,
			truncated: false,
			warnings: [],
		};
		const pipeline = makePipeline({
			spawnWorker: vi.fn<DelegationWorkerPipeline["spawnWorker"]>(async () => ({
				workerText: JSON.stringify(envelope),
				finishReason:
					status === "completed"
						? "completed"
						: status === "failed"
							? "error"
							: "max_iterations",
			})),
		});
		await setMode("always");
		const plan = await makeComposer(pipeline).compose({
			userText: "migrate the module",
		});
		expect(plan.kind).toBe("prompt");
		if (plan.kind !== "prompt") throw new Error("expected a prompt plan");
		return plan.prompt;
	};

	it("hands a completed run to the parent without a failure note", async () => {
		const prompt = await composeWithEnvelope("completed");
		expect(prompt).toContain("<worker_result>");
		const embedded = JSON.parse(
			prompt.split("<worker_result>")[1]?.split("</worker_result>")[0] ?? "{}",
		) as { status: string; hasOpenQuestions: boolean };
		expect(embedded.status).toBe("completed");
		// Open questions survive even for a completed run.
		expect(embedded.hasOpenQuestions).toBe(true);
		// A clean run must not be annotated as failed.
		expect(prompt).not.toContain("Worker finish reason:");
	});

	it("keeps a partial/incomplete run flagged for the parent", async () => {
		const prompt = await composeWithEnvelope("incomplete");
		const embedded = JSON.parse(
			prompt.split("<worker_result>")[1]?.split("</worker_result>")[0] ?? "{}",
		) as { status: string };
		expect(embedded.status).toBe("incomplete");
		expect(prompt).toContain("Worker finish reason: max_iterations");
	});

	it("keeps a failed run flagged for the parent", async () => {
		const prompt = await composeWithEnvelope("failed");
		expect(prompt).toContain("Worker finish reason: error");
	});
});
