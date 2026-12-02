import type { SubAgentsSpawnResult } from "@cline/core";
import { describe, expect, it, vi } from "vitest";
import type { DelegationRuntimeSurface } from "./worker-pipeline";
import {
	createCliWorkerPipeline,
	DelegationPipelineAbortedError,
	extractMessageText,
} from "./worker-pipeline";

type SubAgentList = Awaited<
	ReturnType<DelegationRuntimeSurface["listSubAgents"]>
>;

function makeSurface(overrides: Partial<DelegationRuntimeSurface> = {}) {
	return Object.assign(
		{
			getActiveSessionId: () => "sess-1",
			listSubAgents: vi.fn<DelegationRuntimeSurface["listSubAgents"]>(
				async () => [],
			),
			spawnDelegatedWorker: vi.fn<
				DelegationRuntimeSurface["spawnDelegatedWorker"]
			>(async () => ({
				spawned: true,
				output: {
					text: "WORKER ENVELOPE REPORT",
					iterations: 3,
					finishReason: "completed",
					usage: { inputTokens: 10, outputTokens: 5 },
				},
			})),
			sendToSubAgent: vi.fn<DelegationRuntimeSurface["sendToSubAgent"]>(
				async () => ({ delivered: true }),
			),
			readSubAgentConversation: vi.fn<
				DelegationRuntimeSurface["readSubAgentConversation"]
			>(async () => []),
		},
		overrides,
	);
}

describe("createCliWorkerPipeline — spawnWorker (M3.3 reuse)", () => {
	it("passes the task through to the session spawn and returns the untruncated envelope", async () => {
		const longReport = "X".repeat(20_000);
		const surface = makeSurface({
			spawnDelegatedWorker: vi.fn(
				async (): Promise<SubAgentsSpawnResult> => ({
					spawned: true,
					output: {
						text: longReport,
						iterations: 7,
						finishReason: "completed",
						usage: { inputTokens: 1, outputTokens: 2 },
						contextPreparation: {
							status: "completed",
							mode: "package",
							packageId: "pkg-123",
							warnings: [],
						},
					},
				}),
			),
		});
		const pipeline = createCliWorkerPipeline({ sessionRuntime: surface });
		const outcome = await pipeline.spawnWorker({ task: "Build the thing" });
		expect(surface.spawnDelegatedWorker).toHaveBeenCalledOnce();
		expect(surface.spawnDelegatedWorker).toHaveBeenCalledWith({
			task: "Build the thing",
			signal: undefined,
		});
		// Untruncated result policy: byte-identical pass-through.
		expect(outcome.workerText).toBe(longReport);
		expect(outcome.workerText).toHaveLength(20_000);
		// Context-package provenance is surfaced for the composed turn.
		expect(outcome.packageId).toBe("pkg-123");
		expect(outcome.finishReason).toBe("completed");
	});

	it("maps a missing pipeline (unavailable) to a thrown, non-abort error", async () => {
		const surface = makeSurface({
			spawnDelegatedWorker: vi.fn(async () => ({
				spawned: false as const,
				reason: "unavailable" as const,
			})),
		});
		const pipeline = createCliWorkerPipeline({ sessionRuntime: surface });
		await expect(pipeline.spawnWorker({ task: "t" })).rejects.toThrow(
			/unavailable/,
		);
	});

	it("maps worker aborts to the dedicated abort error", async () => {
		const surface = makeSurface({
			spawnDelegatedWorker: vi.fn(async () => ({
				spawned: false as const,
				reason: "failed" as const,
				error: new Error("The operation was aborted"),
			})),
		});
		const pipeline = createCliWorkerPipeline({ sessionRuntime: surface });
		await expect(pipeline.spawnWorker({ task: "t" })).rejects.toBeInstanceOf(
			DelegationPipelineAbortedError,
		);
	});
});
describe("createCliWorkerPipeline — reuseWorker (L2 control channel)", () => {
	it("sends the follow-up via the control channel and collects the untruncated response", async () => {
		const surface = makeSurface({
			listSubAgents: vi
				.fn()
				.mockResolvedValueOnce([
					{ subAgentId: "w1", role: "worker", running: true },
				])
				.mockResolvedValueOnce([
					{ subAgentId: "w1", role: "worker", running: true },
				])
				.mockResolvedValueOnce([]),
			readSubAgentConversation: vi
				.fn()
				.mockResolvedValueOnce([
					{ role: "user", content: "original task" },
					{ role: "assistant", content: "first report" },
				])
				.mockResolvedValueOnce([
					{ role: "user", content: "original task" },
					{ role: "assistant", content: "first report" },
					{ role: "user", content: "follow-up" },
					{
						role: "assistant",
						content: [
							{ type: "text", text: "FOLLOW-UP " },
							{ type: "text", text: "REPORT" },
						],
					},
				]),
		});
		const pipeline = createCliWorkerPipeline({
			sessionRuntime: surface,
			reusePollIntervalMs: 1,
		});
		const outcome = await pipeline.reuseWorker({
			subAgentId: "w1",
			task: "follow-up task",
		});
		expect(surface.sendToSubAgent).toHaveBeenCalledWith("w1", "follow-up task");
		expect(outcome.timedOut).toBe(false);
		// Joined from the message's text blocks, untruncated.
		expect(outcome.workerText).toBe("FOLLOW-UP \nREPORT");
	});

	it("throws when the worker no longer accepts messages (settled)", async () => {
		const surface = makeSurface({
			sendToSubAgent: vi.fn(async () => ({ delivered: false })),
		});
		const pipeline = createCliWorkerPipeline({
			sessionRuntime: surface,
			reusePollIntervalMs: 1,
		});
		await expect(
			pipeline.reuseWorker({ subAgentId: "w1", task: "t" }),
		).rejects.toThrow(/no longer accepting/);
		// No second agent may be spawned by the pipeline itself.
		expect(surface.spawnDelegatedWorker).not.toHaveBeenCalled();
	});

	it("reports a timeout without a second spawn when the worker keeps running", async () => {
		const surface = makeSurface({
			listSubAgents: vi.fn(
				async (): Promise<SubAgentList> => [
					{ subAgentId: "w1", role: "worker", running: true },
				],
			),
		});
		const pipeline = createCliWorkerPipeline({
			sessionRuntime: surface,
			reusePollTimeoutMs: 40,
			reusePollIntervalMs: 10,
		});
		const outcome = await pipeline.reuseWorker({ subAgentId: "w1", task: "t" });
		expect(outcome.timedOut).toBe(true);
		expect(outcome.workerText).toBeUndefined();
		expect(surface.spawnDelegatedWorker).not.toHaveBeenCalled();
	});
});

describe("createCliWorkerPipeline — listLiveWorkerIds", () => {
	it("lists only running worker-role agents", async () => {
		const surface = makeSurface({
			listSubAgents: vi.fn(
				async (): Promise<SubAgentList> => [
					{ subAgentId: "ctx", role: "context", running: true },
					{ subAgentId: "w1", role: "worker", running: true },
					{ subAgentId: "w2", role: "worker", running: false },
				],
			),
		});
		const pipeline = createCliWorkerPipeline({ sessionRuntime: surface });
		await expect(pipeline.listLiveWorkerIds()).resolves.toEqual(["w1"]);
	});

	it("degrades to no live workers when the service is unavailable", async () => {
		const surface = makeSurface({
			listSubAgents: vi.fn(async () => {
				throw new Error("No active session.");
			}),
		});
		const pipeline = createCliWorkerPipeline({ sessionRuntime: surface });
		await expect(pipeline.listLiveWorkerIds()).resolves.toEqual([]);
	});
});

describe("extractMessageText", () => {
	it("handles string content and text block arrays", () => {
		expect(extractMessageText({ role: "assistant", content: "plain" })).toBe(
			"plain",
		);
		expect(
			extractMessageText({
				role: "assistant",
				content: [
					{ type: "text", text: "a" },
					{ type: "tool_use" },
					{ type: "text", text: "b" },
				],
			}),
		).toBe("a\nb");
		expect(extractMessageText({ role: "assistant" })).toBe("");
	});
});
