import type { HubCommandEnvelope } from "@cline/shared";
import { describe, expect, it, vi } from "vitest";
import type { SubAgentsServiceApi } from "../../../runtime/host/runtime-host";
import { buildHubEvent, type HubTransportContext } from "./context";
import {
	handleSessionSubAgentsAbort,
	handleSessionSubAgentsConversation,
	handleSessionSubAgentsList,
	handleSessionSubAgentsMemory,
	handleSessionSubAgentsSend,
	handleSessionSubAgentsSpawn,
	parseHubSpawnOutput,
	SUBAGENTS_UNAVAILABLE_MESSAGE,
} from "./subagent-handlers";

function createContext(
	sessionHost: Partial<HubTransportContext["sessionHost"]>,
): HubTransportContext {
	return {
		sessionSearch: { removeSession: vi.fn() } as never,
		clients: new Map(),
		sessionState: new Map(),
		pendingApprovals: new Map(),
		pendingCapabilityRequests: new Map(),
		suppressNextTerminalEventBySession: new Map(),
		activeRpcTurnCountBySession: new Map(),
		sessionHost: sessionHost as HubTransportContext["sessionHost"],
		publish: vi.fn(),
		buildEvent: buildHubEvent,
		requestCapability: vi.fn(),
	};
}

function envelope(
	command: HubCommandEnvelope["command"],
	payload: Record<string, unknown>,
): HubCommandEnvelope {
	return { version: "v1", command, requestId: "req-1", payload };
}

function service(overrides: Partial<SubAgentsServiceApi> = {}) {
	return {
		list: vi.fn().mockResolvedValue([]),
		send: vi.fn().mockResolvedValue({ delivered: true }),
		abort: vi.fn().mockResolvedValue({ aborted: true }),
		readConversation: vi.fn().mockResolvedValue([]),
		readMemory: vi.fn().mockResolvedValue({
			topicIndex: "",
			activeContext: "",
			packageRefs: [],
		}),
		...overrides,
	} as unknown as SubAgentsServiceApi;
}

const getSession = () => vi.fn().mockResolvedValue({ sessionId: "sess-1" });

describe("hub subagent control handlers (M7.1)", () => {
	it("lists the subagents of one session through the host service", async () => {
		const subAgents = service({
			list: vi.fn().mockResolvedValue([
				{
					subAgentId: "sub-1",
					conversationId: "conv-1",
					parentAgentId: "agent-root",
					role: "worker",
					task: "do the thing",
					running: true,
				},
			]),
		});
		const ctx = createContext({ subAgents, getSession: getSession() });

		const reply = await handleSessionSubAgentsList(
			ctx,
			envelope("session.subagents.list", { sessionId: "sess-1" }),
		);

		expect(reply.ok).toBe(true);
		expect(subAgents.list).toHaveBeenCalledWith({ sessionId: "sess-1" });
		expect(reply.payload?.subAgents).toEqual([
			{
				subAgentId: "sub-1",
				conversationId: "conv-1",
				parentAgentId: "agent-root",
				role: "worker",
				task: "do the thing",
				running: true,
			},
		]);
	});

	it("scopes list to the addressed session (no cross-session bleed)", async () => {
		const subAgents = service();
		const ctx = createContext({ subAgents, getSession: getSession() });

		await handleSessionSubAgentsList(
			ctx,
			envelope("session.subagents.list", { sessionId: "sess-2" }),
		);

		expect(subAgents.list).toHaveBeenCalledTimes(1);
		expect(subAgents.list).toHaveBeenCalledWith({ sessionId: "sess-2" });
	});

	it("reports the unavailable service instead of inventing an empty list", async () => {
		const ctx = createContext({ getSession: getSession() });

		const reply = await handleSessionSubAgentsList(
			ctx,
			envelope("session.subagents.list", { sessionId: "sess-1" }),
		);

		expect(reply.ok).toBe(false);
		expect(reply.error?.code).toBe("subagents_unavailable");
		expect(reply.error?.message).toBe(SUBAGENTS_UNAVAILABLE_MESSAGE);
	});

	it("routes a message to exactly one subagent of the parent session", async () => {
		const subAgents = service({
			send: vi.fn().mockResolvedValue({ delivered: true }),
		});
		const ctx = createContext({ subAgents, getSession: getSession() });

		const reply = await handleSessionSubAgentsSend(
			ctx,
			envelope("session.subagents.send", {
				sessionId: "sess-1",
				subAgentId: "sub-1",
				text: "follow up",
			}),
		);

		expect(reply.ok).toBe(true);
		expect(reply.payload?.delivered).toBe(true);
		expect(subAgents.send).toHaveBeenCalledWith({
			sessionId: "sess-1",
			subAgentId: "sub-1",
			text: "follow up",
		});
	});

	it("keeps a dropped message a drop (not a silent success)", async () => {
		const subAgents = service({
			send: vi.fn().mockResolvedValue({ delivered: false }),
		});
		const ctx = createContext({ subAgents, getSession: getSession() });

		const reply = await handleSessionSubAgentsSend(
			ctx,
			envelope("session.subagents.send", {
				sessionId: "sess-1",
				subAgentId: "sub-1",
				text: "late",
			}),
		);

		expect(reply.payload?.delivered).toBe(false);
	});

	it("requires both ids so a bare subagent id cannot address another session", async () => {
		const subAgents = service();
		const ctx = createContext({ subAgents, getSession: getSession() });

		const noSub = await handleSessionSubAgentsSend(
			ctx,
			envelope("session.subagents.send", { sessionId: "sess-1", text: "x" }),
		);
		const noSession = await handleSessionSubAgentsSend(
			ctx,
			envelope("session.subagents.send", {
				subAgentId: "sub-1",
				text: "x",
			}),
		);

		expect(noSub.ok).toBe(false);
		expect(noSub.error?.code).toBe("invalid_subagent_id");
		expect(noSession.ok).toBe(false);
		expect(noSession.error?.code).toBe("invalid_session_id");
		expect(subAgents.send).not.toHaveBeenCalled();
	});

	it("aborts only the addressed worker and preserves the reason", async () => {
		const subAgents = service({
			abort: vi.fn().mockResolvedValue({ aborted: true }),
		});
		const ctx = createContext({ subAgents, getSession: getSession() });

		const reply = await handleSessionSubAgentsAbort(
			ctx,
			envelope("session.subagents.abort", {
				sessionId: "sess-1",
				subAgentId: "sub-1",
				reason: "user cancelled",
			}),
		);

		expect(reply.ok).toBe(true);
		expect(reply.payload?.aborted).toBe(true);
		expect(subAgents.abort).toHaveBeenCalledWith({
			sessionId: "sess-1",
			subAgentId: "sub-1",
			reason: "user cancelled",
		});
	});

	it("reports an already-settled worker as not aborted", async () => {
		const subAgents = service({
			abort: vi.fn().mockResolvedValue({ aborted: false }),
		});
		const ctx = createContext({ subAgents, getSession: getSession() });

		const reply = await handleSessionSubAgentsAbort(
			ctx,
			envelope("session.subagents.abort", {
				sessionId: "sess-1",
				subAgentId: "sub-1",
			}),
		);

		expect(reply.payload?.aborted).toBe(false);
	});

	it("returns the subagent's own conversation verbatim", async () => {
		const messages = [
			{ role: "user", content: "seed from parent" },
			{ role: "assistant", content: "worker report" },
		];
		const subAgents = service({
			readConversation: vi.fn().mockResolvedValue(messages),
		});
		const ctx = createContext({ subAgents, getSession: getSession() });

		const reply = await handleSessionSubAgentsConversation(
			ctx,
			envelope("session.subagents.conversation", {
				sessionId: "sess-1",
				subAgentId: "sub-1",
			}),
		);

		expect(reply.payload?.messages).toEqual(messages);
		expect(subAgents.readConversation).toHaveBeenCalledWith({
			sessionId: "sess-1",
			subAgentId: "sub-1",
		});
	});

	it("returns the subagent's persistent memory snapshot", async () => {
		const memory = {
			topicIndex: "# topics",
			activeContext: "binding decisions",
			packageRefs: ["kline://topic/x"],
			packageJson: '{"taskId":"pkg-1"}',
		};
		const subAgents = service({
			readMemory: vi.fn().mockResolvedValue(memory),
		});
		const ctx = createContext({ subAgents, getSession: getSession() });

		const reply = await handleSessionSubAgentsMemory(
			ctx,
			envelope("session.subagents.memory", {
				sessionId: "sess-1",
				subAgentId: "sub-1",
			}),
		);

		expect(reply.payload?.memory).toEqual(memory);
	});
});

describe("hub subagent spawn handler (M7.1)", () => {
	const spawnOutput = {
		text: "[DELEGATED] worker report",
		iterations: 3,
		finishReason: "completed",
		usage: { inputTokens: 10, outputTokens: 20 },
		contextPreparation: {
			status: "completed",
			mode: "package",
			packageId: "pkg-1",
			warnings: [],
		},
		contextStrategy: {
			requested: "fork",
			used: "fork",
			warnings: [
				"fork: seeded 82/82 parent messages (no compaction projection)",
			],
		},
	};

	it("runs the host spawn pipeline and returns the untruncated result", async () => {
		const spawn = vi
			.fn()
			.mockResolvedValue({ spawned: true, output: spawnOutput });
		const subAgents = service({ spawn });
		const ctx = createContext({ subAgents, getSession: getSession() });

		const reply = await handleSessionSubAgentsSpawn(
			ctx,
			envelope("session.subagents.spawn", {
				sessionId: "sess-1",
				task: "count the files",
				systemPrompt: "custom worker prompt",
			}),
		);

		expect(reply.ok).toBe(true);
		expect(reply.payload?.spawned).toBe(true);
		expect(reply.payload?.output).toEqual(spawnOutput);
		expect(spawn).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: "sess-1",
				task: "count the files",
				systemPrompt: "custom worker prompt",
			}),
		);
	});

	it("reports `unavailable` (never a fake success) without a spawn pipeline", async () => {
		const ctx = createContext({
			subAgents: service(),
			getSession: getSession(),
		});

		const reply = await handleSessionSubAgentsSpawn(
			ctx,
			envelope("session.subagents.spawn", {
				sessionId: "sess-1",
				task: "do work",
			}),
		);

		expect(reply.ok).toBe(true);
		expect(reply.payload).toEqual({ spawned: false, reason: "unavailable" });
	});

	it("does not report success when the pipeline says unavailable", async () => {
		const subAgents = service({
			spawn: vi
				.fn()
				.mockResolvedValue({ spawned: false, reason: "unavailable" }),
		});
		const ctx = createContext({ subAgents, getSession: getSession() });

		const reply = await handleSessionSubAgentsSpawn(
			ctx,
			envelope("session.subagents.spawn", {
				sessionId: "sess-1",
				task: "do work",
			}),
		);

		expect(reply.payload).toEqual({ spawned: false, reason: "unavailable" });
	});

	it("surfaces a worker run error as a failed spawn", async () => {
		const subAgents = service({
			spawn: vi.fn().mockResolvedValue({
				spawned: false,
				reason: "failed",
				error: new Error("provider exploded"),
			}),
		});
		const ctx = createContext({ subAgents, getSession: getSession() });

		const reply = await handleSessionSubAgentsSpawn(
			ctx,
			envelope("session.subagents.spawn", {
				sessionId: "sess-1",
				task: "do work",
			}),
		);

		expect(reply.ok).toBe(false);
		expect(reply.error?.code).toBe("subagent_spawn_failed");
		expect(reply.error?.message).toContain("provider exploded");
	});

	it("maps a thrown abort to the abort error code", async () => {
		const subAgents = service({
			spawn: vi.fn().mockRejectedValue(new Error("aborted by user")),
		});
		const ctx = createContext({ subAgents, getSession: getSession() });

		const reply = await handleSessionSubAgentsSpawn(
			ctx,
			envelope("session.subagents.spawn", {
				sessionId: "sess-1",
				task: "do work",
			}),
		);

		expect(reply.ok).toBe(false);
		expect(reply.error?.code).toBe("subagent_aborted");
	});

	it("rejects spawn for an unknown parent session before running anything", async () => {
		const spawn = vi.fn();
		const subAgents = service({ spawn });
		const ctx = createContext({
			subAgents,
			getSession: vi.fn().mockResolvedValue(undefined),
		});

		const reply = await handleSessionSubAgentsSpawn(
			ctx,
			envelope("session.subagents.spawn", {
				sessionId: "sess-missing",
				task: "do work",
			}),
		);

		expect(reply.ok).toBe(false);
		expect(reply.error?.code).toBe("session_not_found");
		expect(spawn).not.toHaveBeenCalled();
	});

	it("rejects an empty task", async () => {
		const ctx = createContext({
			subAgents: service({ spawn: vi.fn() }),
			getSession: getSession(),
		});

		const reply = await handleSessionSubAgentsSpawn(
			ctx,
			envelope("session.subagents.spawn", { sessionId: "sess-1", task: "  " }),
		);

		expect(reply.ok).toBe(false);
		expect(reply.error?.code).toBe("invalid_subagent_task");
	});
});

describe("parseHubSpawnOutput (M7.1)", () => {
	it("round-trips a complete spawn output", () => {
		const output = parseHubSpawnOutput({
			text: "report",
			iterations: 2,
			finishReason: "completed",
			usage: { inputTokens: 5, outputTokens: 6 },
			contextPreparation: {
				status: "completed",
				mode: "package",
				packageId: "pkg-1",
				warnings: ["w"],
			},
			contextStrategy: {
				requested: "fork",
				used: "fork",
				warnings: ["fork: seeded 4/4 parent messages"],
			},
		});

		expect(output.text).toBe("report");
		expect(output.iterations).toBe(2);
		expect(output.finishReason).toBe("completed");
		expect(output.usage).toEqual({ inputTokens: 5, outputTokens: 6 });
		expect(output.contextPreparation?.packageId).toBe("pkg-1");
		expect(output.contextStrategy?.used).toBe("fork");
	});

	it("degrades an unknown finish reason to `error`, never `completed`", () => {
		const output = parseHubSpawnOutput({ text: "x", finishReason: "nonsense" });
		expect(output.finishReason).toBe("error");
	});

	it("keeps a missing payload a failure, not a success", () => {
		const output = parseHubSpawnOutput(undefined);
		expect(output.text).toBe("");
		expect(output.finishReason).toBe("error");
	});
});
