import type { AgentEvent } from "@cline/core";
import { describe, expect, it, vi } from "vitest";
import { isTeammateAgentEvent, subscribeToAgentEvents } from "./session-events";

type AgentDoneEvent = Extract<AgentEvent, { type: "done" }>;

describe("subscribeToAgentEvents", () => {
	const done = ({
		iterations,
		text = "ok",
		usage,
	}: {
		iterations: number;
		text?: string;
		usage?: AgentDoneEvent["usage"];
	}): AgentDoneEvent => ({
		type: "done",
		reason: "completed",
		iterations,
		text,
		...(usage ? { usage } : {}),
	});

	it("suppresses duplicate structured done events", () => {
		const sessionManager = {
			subscribe: vi.fn((listener: (event: unknown) => void) => {
				listener({
					type: "agent_event",
					payload: {
						event: done({ iterations: 5 }),
					},
				});
				listener({
					type: "agent_event",
					payload: {
						event: done({ iterations: 0, text: "" }),
					},
				});
				return () => {};
			}),
		};
		const onAgentEvent = vi.fn();

		subscribeToAgentEvents(sessionManager, onAgentEvent);

		expect(onAgentEvent).toHaveBeenCalledTimes(1);
		expect(onAgentEvent).toHaveBeenCalledWith(
			expect.objectContaining({ iterations: 5 }),
		);
	});

	it("suppresses duplicate chunk-parsed done events", () => {
		const sessionManager = {
			subscribe: vi.fn((listener: (event: unknown) => void) => {
				listener({
					type: "chunk",
					payload: {
						stream: "agent",
						chunk: JSON.stringify(done({ iterations: 5 })),
					},
				});
				listener({
					type: "chunk",
					payload: {
						stream: "agent",
						chunk: JSON.stringify(done({ iterations: 0 })),
					},
				});
				return () => {};
			}),
		};
		const onAgentEvent = vi.fn();

		subscribeToAgentEvents(sessionManager, onAgentEvent);

		expect(onAgentEvent).toHaveBeenCalledTimes(1);
		expect(onAgentEvent).toHaveBeenCalledWith(
			expect.objectContaining({ iterations: 5 }),
		);
	});

	it("emits a later richer structured done event", () => {
		const richUsage: AgentDoneEvent["usage"] = {
			inputTokens: 10,
			outputTokens: 20,
		};
		const sessionManager = {
			subscribe: vi.fn((listener: (event: unknown) => void) => {
				listener({
					type: "agent_event",
					payload: {
						event: done({ iterations: 0, text: "" }),
					},
				});
				listener({
					type: "agent_event",
					payload: {
						event: done({
							iterations: 5,
							text: "final answer",
							usage: richUsage,
						}),
					},
				});
				return () => {};
			}),
		};
		const onAgentEvent = vi.fn();

		subscribeToAgentEvents(sessionManager, onAgentEvent);

		expect(onAgentEvent).toHaveBeenCalledTimes(2);
		expect(onAgentEvent).toHaveBeenLastCalledWith(
			expect.objectContaining({
				iterations: 5,
				text: "final answer",
				usage: richUsage,
			}),
		);
	});

	it("emits a richer structured done after a chunk fallback done", () => {
		const sessionManager = {
			subscribe: vi.fn((listener: (event: unknown) => void) => {
				listener({
					type: "chunk",
					payload: {
						stream: "agent",
						chunk: JSON.stringify(done({ iterations: 0, text: "" })),
					},
				});
				listener({
					type: "agent_event",
					payload: {
						event: done({ iterations: 5, text: "final answer" }),
					},
				});
				return () => {};
			}),
		};
		const onAgentEvent = vi.fn();

		subscribeToAgentEvents(sessionManager, onAgentEvent);

		expect(onAgentEvent).toHaveBeenCalledTimes(2);
		expect(onAgentEvent).toHaveBeenLastCalledWith(
			expect.objectContaining({ iterations: 5, text: "final answer" }),
		);
	});

	it("emits done events for separate turns", () => {
		const sessionManager = {
			subscribe: vi.fn((listener: (event: unknown) => void) => {
				listener({
					type: "agent_event",
					payload: {
						event: done({ iterations: 5 }),
					},
				});
				listener({
					type: "agent_event",
					payload: {
						event: { type: "iteration_start", iteration: 1 },
					},
				});
				listener({
					type: "agent_event",
					payload: {
						event: done({ iterations: 1 }),
					},
				});
				return () => {};
			}),
		};
		const onAgentEvent = vi.fn();

		subscribeToAgentEvents(sessionManager, onAgentEvent);

		expect(onAgentEvent).toHaveBeenCalledTimes(3);
		expect(onAgentEvent).toHaveBeenLastCalledWith(
			expect.objectContaining({ type: "done", iterations: 1 }),
		);
	});

	it("keeps teammate usage while suppressing teammate output", () => {
		const teammateText: AgentEvent = {
			type: "content_start",
			contentType: "text",
			text: "hidden teammate output",
		};
		const teammateUsage: AgentEvent = {
			type: "usage",
			inputTokens: 7,
			outputTokens: 5,
			cost: 0.12,
			totalInputTokens: 7,
			totalOutputTokens: 5,
			totalCost: 0.12,
		};
		const leadText: AgentEvent = {
			type: "content_start",
			contentType: "text",
			text: "lead output",
		};
		const sessionManager = {
			subscribe: vi.fn((listener: (event: unknown) => void) => {
				listener({
					type: "agent_event",
					payload: {
						teamRole: "teammate",
						event: teammateText,
					},
				});
				listener({
					type: "agent_event",
					payload: {
						teamRole: "teammate",
						event: teammateUsage,
					},
				});
				listener({
					type: "agent_event",
					payload: {
						teamRole: "lead",
						event: leadText,
					},
				});
				return () => {};
			}),
		};
		const onAgentEvent = vi.fn();

		subscribeToAgentEvents(sessionManager, onAgentEvent);

		expect(onAgentEvent).toHaveBeenCalledTimes(2);
		expect(onAgentEvent).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				type: "usage",
				inputTokens: 7,
				teamRole: "teammate",
			}),
		);
		expect(onAgentEvent).toHaveBeenNthCalledWith(2, leadText);
	});

	it("stamps teammate usage events forwarded to the main stream", () => {
		const teammateUsage: AgentEvent = {
			type: "usage",
			agentId: "runtime-teammate-1",
			parentAgentId: null,
			inputTokens: 218_413,
			outputTokens: 512,
			cost: 0.4,
			totalInputTokens: 218_413,
			totalOutputTokens: 512,
			totalCost: 0.4,
		};
		const sessionManager = {
			subscribe: vi.fn((listener: (event: unknown) => void) => {
				listener({
					type: "agent_event",
					payload: { teamRole: "teammate", event: teammateUsage },
				});
				return () => {};
			}),
		};
		const onAgentEvent = vi.fn();

		subscribeToAgentEvents(sessionManager, onAgentEvent);

		expect(onAgentEvent).toHaveBeenCalledTimes(1);
		const forwarded = onAgentEvent.mock.calls[0][0] as AgentEvent;
		// The stamp carries the payload's teamRole so consumers can attribute
		// the event without guessing from token magnitudes.
		expect(isTeammateAgentEvent(forwarded)).toBe(true);
		expect(forwarded).toMatchObject({
			type: "usage",
			agentId: "runtime-teammate-1",
			parentAgentId: null,
			inputTokens: 218_413,
			outputTokens: 512,
			cost: 0.4,
			totalCost: 0.4,
			teamRole: "teammate",
		});
	});

	it("forwards lead and spawn_agent worker usage events unstamped, interleaved with teammate usage", () => {
		const leadUsage: AgentEvent = {
			type: "usage",
			agentId: "lead-agent",
			parentAgentId: null,
			inputTokens: 24_194,
			outputTokens: 300,
			cost: 0.01,
			totalInputTokens: 24_194,
			totalOutputTokens: 300,
			totalCost: 0.01,
		};
		const workerUsage: AgentEvent = {
			type: "usage",
			agentId: "worker-1",
			parentAgentId: "lead-agent",
			inputTokens: 93_606,
			outputTokens: 120,
			cost: 0.02,
			totalInputTokens: 93_606,
			totalOutputTokens: 120,
			totalCost: 0.02,
		};
		const teammateUsage: AgentEvent = {
			type: "usage",
			agentId: "runtime-teammate-1",
			parentAgentId: null,
			inputTokens: 218_413,
			outputTokens: 900,
			cost: 0.4,
			totalInputTokens: 218_413,
			totalOutputTokens: 900,
			totalCost: 0.4,
		};
		const sessionManager = {
			subscribe: vi.fn((listener: (event: unknown) => void) => {
				listener({ type: "agent_event", payload: { event: leadUsage } });
				listener({ type: "agent_event", payload: { event: workerUsage } });
				listener({
					type: "agent_event",
					payload: { teamRole: "teammate", event: teammateUsage },
				});
				return () => {};
			}),
		};
		const onAgentEvent = vi.fn();

		subscribeToAgentEvents(sessionManager, onAgentEvent);

		expect(onAgentEvent).toHaveBeenCalledTimes(3);
		const first = onAgentEvent.mock.calls[0][0] as AgentEvent;
		const second = onAgentEvent.mock.calls[1][0] as AgentEvent;
		const third = onAgentEvent.mock.calls[2][0] as AgentEvent;
		// Lead and spawn_agent worker events keep their original metadata
		// (worker events identify via parentAgentId, not via the stamp).
		expect(first).toBe(leadUsage);
		expect(isTeammateAgentEvent(first)).toBe(false);
		expect(second).toBe(workerUsage);
		expect(isTeammateAgentEvent(second)).toBe(false);
		// Teammate usage is stamped so the UI can attribute it.
		expect(third).not.toBe(teammateUsage);
		expect(isTeammateAgentEvent(third)).toBe(true);
		expect(third).toMatchObject({ inputTokens: 218_413, cost: 0.4 });
	});
});
