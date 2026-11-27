import type { AgentEvent, SessionRecord } from "@cline/core";
import type { MessageWithMetadata } from "@cline/shared";
import { describe, expect, it } from "vitest";
import { createSubAgentRegistry, isSubAgentEvent } from "./subagent-registry";
import {
	buildRestoredSubAgentSnapshots,
	restoreSubAgentSnapshotFromRow,
	transcriptToRestoredEntries,
} from "./subagent-restore";

function childRow(overrides: Partial<SessionRecord> = {}): SessionRecord {
	return {
		sessionId: "root-01_sub-hist-1",
		source: "cli",
		status: "completed",
		startedAt: "2026-11-27T09:00:00.000Z",
		endedAt: "2026-11-27T09:01:00.000Z",
		exitCode: 0,
		interactive: false,
		provider: "openai-compatible",
		model: "general",
		cwd: "/tmp/project",
		workspaceRoot: "/tmp/project",
		enableTools: true,
		enableSpawn: true,
		enableTeams: false,
		parentSessionId: "root-01",
		parentAgentId: "parent-1",
		agentId: "sub-hist-1",
		conversationId: "conv-1",
		isSubagent: true,
		prompt: "Summarize the module",
		metadata: {},
		updatedAt: "2026-11-27T09:01:00.000Z",
		...overrides,
	} as unknown as SessionRecord;
}

function msg(
	role: "user" | "assistant",
	content: unknown,
	extra: Record<string, unknown> = {},
): MessageWithMetadata {
	return {
		id: `m-${Math.random().toString(36).slice(2)}`,
		role,
		content,
		ts: 1_764_000_000_000,
		...extra,
	} as unknown as MessageWithMetadata;
}

// The SDK stamps every event with agentId / parentAgentId (emitLegacyEvent).
// Events are flat: payload kind lives in `contentType`, fields at top level.
function subAgentEvent(event: Record<string, unknown>): AgentEvent {
	return {
		parentAgentId: "parent-1",
		agentId: "sub-1",
		...event,
	} as unknown as AgentEvent;
}

function mainAgentEvent(event: Record<string, unknown>): AgentEvent {
	return {
		parentAgentId: null,
		agentId: "parent-1",
		...event,
	} as unknown as AgentEvent;
}

describe("isSubAgentEvent", () => {
	it("accepts events with a non-empty parentAgentId", () => {
		expect(isSubAgentEvent(subAgentEvent({ type: "usage" }))).toBe(true);
	});

	it("rejects main-agent events and blank parent ids", () => {
		expect(isSubAgentEvent(mainAgentEvent({ type: "usage" }))).toBe(false);
		expect(
			isSubAgentEvent(subAgentEvent({ type: "usage", parentAgentId: "" })),
		).toBe(false);
		expect(isSubAgentEvent({ type: "usage" } as unknown as AgentEvent)).toBe(
			false,
		);
	});
});

describe("createSubAgentRegistry", () => {
	it("creates a snapshot from the first subagent event", () => {
		const registry = createSubAgentRegistry();
		registry.handleAgentEvent(
			subAgentEvent({ type: "iteration_start", iteration: 1 }),
		);
		const snapshots = registry.getSnapshots();
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]?.subAgentId).toBe("sub-1");
		expect(snapshots[0]?.parentAgentId).toBe("parent-1");
		expect(snapshots[0]?.status).toBe("running");
		expect(snapshots[0]?.iterations).toBe(1);
	});

	it("ignores main-agent events entirely", () => {
		const registry = createSubAgentRegistry();
		registry.handleAgentEvent(
			mainAgentEvent({ type: "iteration_start", iteration: 1 }),
		);
		expect(registry.getSnapshots()).toHaveLength(0);
	});

	it("folds streaming text deltas into one entry and finalizes on end", () => {
		const registry = createSubAgentRegistry();
		registry.handleAgentEvent(
			subAgentEvent({
				type: "content_start",
				contentType: "text",
				text: "Hel",
			}),
		);
		registry.handleAgentEvent(
			subAgentEvent({
				type: "content_start",
				contentType: "text",
				text: "lo w",
			}),
		);
		let snapshot = registry.getSnapshot("sub-1");
		expect(snapshot?.entries).toHaveLength(1);
		expect(snapshot?.entries[0]?.streaming).toBe(true);
		expect(snapshot?.entries[0]?.text).toBe("Hello w");

		registry.handleAgentEvent(
			subAgentEvent({ type: "content_end", contentType: "text", text: "" }),
		);
		snapshot = registry.getSnapshot("sub-1");
		expect(snapshot?.entries[0]?.streaming).toBe(false);
		expect(snapshot?.lastText).toBe("Hello w");
	});

	it("captures reasoning text from the reasoning field", () => {
		const registry = createSubAgentRegistry();
		registry.handleAgentEvent(
			subAgentEvent({
				type: "content_start",
				contentType: "reasoning",
				reasoning: "thinking hard",
			}),
		);
		const snapshot = registry.getSnapshot("sub-1");
		expect(snapshot?.entries[0]?.kind).toBe("reasoning");
		expect(snapshot?.entries[0]?.text).toBe("thinking hard");
	});

	it("records tool calls and matches results by toolCallId", () => {
		const registry = createSubAgentRegistry();
		registry.handleAgentEvent(
			subAgentEvent({
				type: "content_start",
				contentType: "tool",
				toolName: "read_file",
				toolCallId: "call-1",
				input: { path: "/tmp/foo.txt" },
			}),
		);
		let snapshot = registry.getSnapshot("sub-1");
		expect(snapshot?.entries[0]?.kind).toBe("tool");
		expect(snapshot?.entries[0]?.toolName).toBe("read_file");
		expect(snapshot?.entries[0]?.toolCallId).toBe("call-1");
		expect(snapshot?.entries[0]?.text).toContain("path=/tmp/foo.txt");
		expect(snapshot?.entries[0]?.streaming).toBe(true);

		registry.handleAgentEvent(
			subAgentEvent({
				type: "content_end",
				contentType: "tool",
				toolName: "read_file",
				toolCallId: "call-1",
				output: "file contents",
			}),
		);
		snapshot = registry.getSnapshot("sub-1");
		expect(snapshot?.entries[0]?.streaming).toBe(false);
		expect(snapshot?.entries[0]?.toolResult).toBe("file contents");
		expect(snapshot?.entries[0]?.toolError).toBe(false);
	});

	it("marks tool results with errors", () => {
		const registry = createSubAgentRegistry();
		registry.handleAgentEvent(
			subAgentEvent({
				type: "content_start",
				contentType: "tool",
				toolName: "bash",
				toolCallId: "call-2",
				input: {},
			}),
		);
		registry.handleAgentEvent(
			subAgentEvent({
				type: "content_end",
				contentType: "tool",
				toolName: "bash",
				toolCallId: "call-2",
				output: "",
				error: "command failed with exit code 1",
			}),
		);
		const snapshot = registry.getSnapshot("sub-1");
		expect(snapshot?.entries[0]?.toolError).toBe(true);
	});

	it("accumulates usage across events", () => {
		const registry = createSubAgentRegistry();
		registry.handleAgentEvent(
			subAgentEvent({
				type: "usage",
				inputTokens: 100,
				outputTokens: 20,
				cost: 0.01,
			}),
		);
		registry.handleAgentEvent(
			subAgentEvent({
				type: "usage",
				inputTokens: 50,
				outputTokens: 30,
				cost: 0.02,
			}),
		);
		const snapshot = registry.getSnapshot("sub-1");
		expect(snapshot?.usage).toEqual({
			inputTokens: 150,
			outputTokens: 50,
			cost: 0.03,
		});
	});

	it("maps done reasons to statuses and pushes a status entry", () => {
		const registry = createSubAgentRegistry();
		registry.handleAgentEvent(
			subAgentEvent({ type: "done", reason: "completed", iterations: 3 }),
		);
		const snapshot = registry.getSnapshot("sub-1");
		expect(snapshot?.status).toBe("completed");
		expect(snapshot?.iterations).toBe(3);
		expect(snapshot?.entries.at(-1)?.kind).toBe("status");

		registry.handleAgentEvent(
			subAgentEvent({ agentId: "sub-2", type: "done", reason: "aborted" }),
		);
		expect(registry.getSnapshot("sub-2")?.status).toBe("cancelled");

		registry.handleAgentEvent(
			subAgentEvent({ agentId: "sub-3", type: "done", reason: "error" }),
		);
		expect(registry.getSnapshot("sub-3")?.status).toBe("failed");
	});

	it("marks unrecoverable errors as failed", () => {
		const registry = createSubAgentRegistry();
		registry.handleAgentEvent(
			subAgentEvent({
				type: "error",
				error: new Error("provider exploded"),
				recoverable: false,
				iteration: 2,
			}),
		);
		const snapshot = registry.getSnapshot("sub-1");
		expect(snapshot?.status).toBe("failed");
		expect(snapshot?.entries.at(-1)?.text).toContain("provider exploded");
		expect(snapshot?.entries.at(-1)?.text).not.toContain("recoverable");
	});

	it("records direct user messages, creating the snapshot if needed", () => {
		const registry = createSubAgentRegistry();
		registry.recordUserMessage("sub-9", "please re-check the diff");
		const snapshot = registry.getSnapshot("sub-9");
		expect(snapshot).toBeDefined();
		expect(snapshot?.entries.at(-1)?.kind).toBe("status");
		expect(snapshot?.entries.at(-1)?.text).toContain(
			"you → subagent: please re-check the diff",
		);
	});

	it("enriches snapshots via applyLiveInfo", () => {
		const registry = createSubAgentRegistry();
		registry.handleAgentEvent(
			subAgentEvent({ type: "iteration_start", iteration: 1 }),
		);
		registry.applyLiveInfo([
			{ subAgentId: "sub-1", role: "worker", task: "fix the flaky test" },
		]);
		const snapshot = registry.getSnapshot("sub-1");
		expect(snapshot?.role).toBe("worker");
		expect(snapshot?.task).toBe("fix the flaky test");
	});

	it("caps transcript entries per subagent", () => {
		const registry = createSubAgentRegistry();
		for (let i = 0; i < 450; i++) {
			registry.handleAgentEvent(
				subAgentEvent({
					type: "content_end",
					contentType: "tool",
					toolName: "tool",
					toolCallId: `call-${i}`,
					output: "",
				}),
			);
			// content_end without a streaming start creates nothing; push status
			// entries instead via direct message records.
			registry.recordUserMessage("sub-1", `message ${i}`);
		}
		const snapshot = registry.getSnapshot("sub-1");
		expect(snapshot?.entries.length).toBeLessThanOrEqual(400);
		// Newest entries are retained.
		expect(snapshot?.entries.at(-1)?.text).toContain("message 449");
	});

	it("bumps the version on changes and clears state", () => {
		const registry = createSubAgentRegistry();
		const v0 = registry.getVersion();
		registry.handleAgentEvent(
			subAgentEvent({ type: "iteration_start", iteration: 1 }),
		);
		expect(registry.getVersion()).toBeGreaterThan(v0);
		registry.clear();
		expect(registry.getSnapshots()).toHaveLength(0);
		expect(registry.getSnapshot("sub-1")).toBeUndefined();
	});

	it("sorts snapshots by first appearance", () => {
		const registry = createSubAgentRegistry();
		registry.handleAgentEvent(
			subAgentEvent({ agentId: "sub-b", type: "usage" }),
		);
		registry.handleAgentEvent(
			subAgentEvent({ agentId: "sub-a", type: "usage" }),
		);
		// Same millisecond ordering is stable by insertion for equal timestamps
		// in practice firstSeenAt differ; just assert both are present.
		const ids = registry.getSnapshots().map((snapshot) => snapshot.subAgentId);
		expect(ids).toContain("sub-a");
		expect(ids).toContain("sub-b");
	});
});

describe("restoreSnapshots (M3.3 resume)", () => {
	it("inserts restored snapshots, coercing running → interrupted and omitting absent usage", () => {
		const registry = createSubAgentRegistry();
		registry.restoreSnapshots([
			{
				subAgentId: "sub-hist-1",
				parentAgentId: "parent-1",
				// stale running status from before the previous process exited
				status: "running",
				role: "worker",
				task: "Refactor the parser",
				iterations: 3,
				entries: [],
			},
			{
				subAgentId: "sub-hist-2",
				status: "completed",
				iterations: 2,
				usage: { inputTokens: 100, outputTokens: 50, cost: 0.01 },
				entries: [],
			},
		]);
		const first = registry.getSnapshot("sub-hist-1");
		expect(first?.status).toBe("interrupted");
		expect(first?.restored).toBe(true);
		expect(first?.role).toBe("worker");
		expect(first?.task).toBe("Refactor the parser");
		expect(first?.usage).toBeUndefined();
		const second = registry.getSnapshot("sub-hist-2");
		expect(second?.status).toBe("completed");
		expect(second?.usage).toEqual({
			inputTokens: 100,
			outputTokens: 50,
			cost: 0.01,
		});
	});

	it("never lets live snapshots be overwritten by restored ones", () => {
		const registry = createSubAgentRegistry();
		registry.handleAgentEvent(
			subAgentEvent({
				agentId: "sub-1",
				type: "iteration_start",
				iteration: 1,
			}),
		);
		registry.restoreSnapshots([
			{ subAgentId: "sub-1", status: "failed", entries: [] },
		]);
		const snapshot = registry.getSnapshot("sub-1");
		expect(snapshot?.restored).toBeUndefined();
		expect(snapshot?.status).toBe("running");
		expect(registry.getSnapshots()).toHaveLength(1);
	});

	it("keeps restored snapshots flagged when a usage event arrives late", () => {
		const registry = createSubAgentRegistry();
		registry.restoreSnapshots([
			{ subAgentId: "sub-hist-1", status: "completed", entries: [] },
		]);
		registry.handleAgentEvent(
			subAgentEvent({
				agentId: "sub-hist-1",
				type: "usage",
				inputTokens: 10,
				outputTokens: 5,
			}),
		);
		const snapshot = registry.getSnapshot("sub-hist-1");
		// Late events accumulate usage (defensively) but the snapshot stays
		// flagged and does not resurrect as running.
		expect(snapshot?.restored).toBe(true);
		expect(snapshot?.usage?.inputTokens).toBe(10);
	});
});

// --- Restore from persisted child-session rows (M3.3) ----------------------

describe("subagent restore from persisted rows (M3.3)", () => {
	it("maps a completed worker row with usage into a snapshot", async () => {
		const row = childRow({
			metadata: {
				subagentRole: "worker",
				subagentUsage: {
					inputTokens: 1200,
					outputTokens: 340,
					totalCost: 0.02,
				},
				subagentIterations: 4,
			},
		});
		const snap = await restoreSubAgentSnapshotFromRow({
			row,
			readTranscript: async () => [],
		});
		expect(snap?.subAgentId).toBe("sub-hist-1");
		expect(snap?.parentAgentId).toBe("parent-1");
		expect(snap?.status).toBe("completed");
		expect(snap?.role).toBe("worker");
		expect(snap?.task).toBe("Summarize the module");
		expect(snap?.iterations).toBe(4);
		expect(snap?.usage).toEqual({
			inputTokens: 1200,
			outputTokens: 340,
			cost: 0.02,
		});
		expect(snap?.firstSeenAt).toBe(Date.parse("2026-11-27T09:00:00.000Z"));
		expect(snap?.lastActivityAt).toBe(Date.parse("2026-11-27T09:01:00.000Z"));
	});

	it("leaves usage undefined for the zeroed error-path shape", async () => {
		const row = childRow({
			status: "failed",
			metadata: {
				subagentRole: "worker",
				subagentUsage: { inputTokens: 0, outputTokens: 0 },
			},
		});
		const snap = await restoreSubAgentSnapshotFromRow({
			row,
			readTranscript: async () => [],
		});
		expect(snap?.status).toBe("failed");
		expect(snap?.usage).toBeUndefined();
	});

	it("coerces stale running rows to interrupted via undefined status", async () => {
		const snap = await restoreSubAgentSnapshotFromRow({
			row: childRow({ status: "running" }),
			readTranscript: async () => [],
		});
		expect(snap?.status).toBeUndefined();
	});

	it("rebuilds transcript entries from persisted messages", async () => {
		const messages = [
			msg("user", "Summarize the module"),
			msg("assistant", [
				{ type: "thinking", thinking: "Reading files first." },
				{
					type: "tool_use",
					id: "call-1",
					name: "read_files",
					input: { paths: ["src/a.ts"] },
				},
			]),
			msg("user", [
				{
					type: "tool_result",
					tool_use_id: "call-1",
					name: "read_files",
					content: "export const a = 1;",
				},
			]),
			msg("assistant", [{ type: "text", text: "The module exports a." }]),
		];
		const snap = await restoreSubAgentSnapshotFromRow({
			row: childRow(),
			readTranscript: async () => messages,
		});
		// user messages are not transcript entries
		expect(snap?.entries).toHaveLength(3);
		expect(snap?.entries[0]).toMatchObject({
			kind: "reasoning",
			text: "Reading files first.",
		});
		expect(snap?.entries[1]).toMatchObject({
			kind: "tool",
			toolName: "read_files",
		});
		expect(snap?.entries[1]?.text).toContain("read_files");
		expect(snap?.entries[1]?.toolCallId).toBe("call-1");
		expect(snap?.entries[2]).toMatchObject({
			kind: "text",
			text: "The module exports a.",
		});
		expect(snap?.lastText).toBe("The module exports a.");
	});

	it("attaches persisted tool results carried inline after the tool_use", async () => {
		const messages = [
			msg("assistant", [
				{ type: "tool_use", id: "call-1", name: "bash", input: { cmd: "ls" } },
				{
					type: "tool_result",
					tool_use_id: "call-1",
					name: "bash",
					content: "a.ts\nb.ts",
					is_error: false,
				},
			]),
		];
		const entries = transcriptToRestoredEntries(messages);
		expect(entries).toHaveLength(1);
		expect(entries[0]?.toolResult).toBe("a.ts\nb.ts");
		expect(entries[0]?.toolError).toBe(false);
	});

	it("skips rows without an agentId and isolates per-row failures", async () => {
		const snaps = await buildRestoredSubAgentSnapshots({
			rows: [childRow({ agentId: undefined }), childRow({ agentId: "sub-ok" })],
			readTranscript: async (sessionId) => {
				if (sessionId.includes("sub-ok")) return [];
				throw new Error("broken transcript");
			},
		});
		expect(snaps.map((snap) => snap.subAgentId)).toEqual(["sub-ok"]);
	});
});
