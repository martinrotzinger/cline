import type { MessageWithMetadata } from "@cline/shared";
import { describe, expect, it, vi } from "vitest";
import {
	buildDelegatedAgentConfig,
	createDelegatedAgentConfigProvider,
	createDelegatedAgentRunControl,
	createSubAgentMessageQueue,
} from "./delegated-agent";

describe("buildDelegatedAgentConfig", () => {
	it("inherits the parent distinctId and sessionId for telemetry grouping", () => {
		const configProvider = createDelegatedAgentConfigProvider({
			providerId: "anthropic",
			modelId: "claude-sonnet-4-5",
			distinctId: "user-123",
			sessionId: "sess-parent",
		});

		const config = buildDelegatedAgentConfig({
			kind: "subagent",
			prompt: "review the diff",
			tools: [],
			configProvider,
			parentAgentId: "agent-lead",
		});

		expect(config.distinctId).toBe("user-123");
		expect(config.sessionId).toBe("sess-parent");
		expect(config.parentAgentId).toBe("agent-lead");
	});

	it("leaves identity fields undefined when the parent has none", () => {
		const configProvider = createDelegatedAgentConfigProvider({
			providerId: "anthropic",
			modelId: "claude-sonnet-4-5",
		});

		const config = buildDelegatedAgentConfig({
			kind: "subagent",
			prompt: "review the diff",
			tools: [],
			configProvider,
		});

		expect(config.distinctId).toBeUndefined();
		expect(config.sessionId).toBeUndefined();
	});
});

describe("createSubAgentMessageQueue + createDelegatedAgentRunControl", () => {
	const makeAgent = () => ({
		notifyPendingUserMessage: vi.fn(),
		// Shape-compatible snapshot stub: the assertions below only check
		// proxying, the payload typing is exercised by SessionRuntime.
		getMessages: vi.fn(
			() => [{ role: "user", content: "hi" }] as MessageWithMetadata[],
		),
	});

	it("drains queued user messages oldest first (queue shared with the agent config)", () => {
		const queue = createSubAgentMessageQueue();
		expect(queue.drain()).toBeUndefined();

		queue.push("first");
		queue.push("second");
		expect(queue.size()).toBe(2);
		expect(queue.drain()).toBe("first");
		expect(queue.drain()).toBe("second");
		expect(queue.drain()).toBeUndefined();
	});

	it("sendMessage queues, notifies the agent, and reports delivery; blanks are rejected", () => {
		const queue = createSubAgentMessageQueue();
		const agent = makeAgent();
		const { control } = createDelegatedAgentRunControl({
			agent,
			messageQueue: queue,
			subAgentId: "sub-1",
			conversationId: "conv-1",
			parentAgentId: "parent-1",
			role: "worker",
			task: "do things",
			abortController: new AbortController(),
		});

		expect(control.sendMessage("  do it faster  ")).toBe(true);
		expect(queue.drain()).toBe("do it faster");
		expect(agent.notifyPendingUserMessage).toHaveBeenCalledOnce();

		// Whitespace-only messages are dropped, not queued.
		expect(control.sendMessage("   ")).toBe(false);
		expect(queue.size()).toBe(0);
	});

	it("after markSettled the control stops accepting messages and aborts", () => {
		const queue = createSubAgentMessageQueue();
		const agent = makeAgent();
		const abortController = new AbortController();
		const { control, markSettled } = createDelegatedAgentRunControl({
			agent,
			messageQueue: queue,
			subAgentId: "sub-1",
			conversationId: "conv-1",
			parentAgentId: "parent-1",
			role: "worker",
			task: "t",
			abortController,
		});

		markSettled();
		expect(control.isRunning()).toBe(false);
		expect(control.sendMessage("late")).toBe(false);
		expect(queue.size()).toBe(0);
		expect(agent.notifyPendingUserMessage).not.toHaveBeenCalled();

		control.abort("user cancelled");
		expect(abortController.signal.aborted).toBe(false);
	});

	it("before settle, abort aborts only this agent's controller with a default reason", () => {
		const abortController = new AbortController();
		const { control } = createDelegatedAgentRunControl({
			agent: makeAgent(),
			messageQueue: createSubAgentMessageQueue(),
			subAgentId: "sub-1",
			conversationId: "conv-1",
			parentAgentId: "parent-1",
			role: "context",
			task: "t",
			abortController,
		});

		control.abort();
		expect(abortController.signal.aborted).toBe(true);
		expect(abortController.signal.reason).toBe("subagent cancelled by user");
	});

	it("getMessages proxies to the agent snapshot", () => {
		const agent = makeAgent();
		const { control } = createDelegatedAgentRunControl({
			agent,
			messageQueue: createSubAgentMessageQueue(),
			subAgentId: "sub-1",
			conversationId: "conv-1",
			parentAgentId: "parent-1",
			role: "worker",
			task: "t",
			abortController: new AbortController(),
		});

		expect(control.getMessages()).toEqual([{ role: "user", content: "hi" }]);
		expect(agent.getMessages).toHaveBeenCalledOnce();
	});

	it("control carries identity fields used by the host registry and UI", () => {
		const { control } = createDelegatedAgentRunControl({
			agent: makeAgent(),
			messageQueue: createSubAgentMessageQueue(),
			subAgentId: "sub-9",
			conversationId: "conv-9",
			parentAgentId: "parent-9",
			role: "worker",
			task: "the delegated task",
			abortController: new AbortController(),
		});

		expect(control.subAgentId).toBe("sub-9");
		expect(control.conversationId).toBe("conv-9");
		expect(control.parentAgentId).toBe("parent-9");
		expect(control.role).toBe("worker");
		expect(control.task).toBe("the delegated task");
	});
});
