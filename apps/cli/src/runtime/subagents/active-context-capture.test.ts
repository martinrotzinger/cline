import { describe, expect, it } from "vitest";
import {
	type ActiveContextCapture,
	type AgentBeforeModelContextLike,
	createActiveContextCapture,
} from "./active-context-capture";

// The capture hook is typed against the SDK's rich AgentBeforeModelContext;
// tests drive it through the loose structural shape it actually reads.
type BeforeModelHook = (context: AgentBeforeModelContextLike) => unknown;

function callHook(
	capture: ActiveContextCapture,
	context: AgentBeforeModelContextLike,
): unknown {
	return (capture.hooks.beforeModel as BeforeModelHook | undefined)?.(context);
}

function makeContext(
	overrides: Partial<AgentBeforeModelContextLike> = {},
): AgentBeforeModelContextLike {
	return {
		snapshot: { agentId: "sub-1", conversationId: "conv-1" },
		request: {
			systemPrompt: "You are a helpful subagent.",
			messages: [
				{ role: "user", content: "hello subagent" },
				{ role: "assistant", content: [{ type: "text", text: "hi" }] },
			],
			tools: [{ name: "read_file" }, "bash", { name: undefined }],
		},
		...overrides,
	};
}

describe("createActiveContextCapture", () => {
	it("captures a display snapshot in the beforeModel hook", () => {
		const capture = createActiveContextCapture();
		const returned = callHook(capture, makeContext());
		// The hook never mutates the request.
		expect(returned).toBeUndefined();

		const snapshot = capture.get("sub-1");
		expect(snapshot).toBeDefined();
		expect(snapshot?.systemPrompt).toBe("You are a helpful subagent.");
		expect(snapshot?.totalMessages).toBe(2);
		expect(snapshot?.messagesTruncated).toBe(false);
		expect(snapshot?.messages[0]?.role).toBe("user");
		expect(snapshot?.messages[0]?.preview).toBe("hello subagent");
		// Array content joins text parts; char count is the serialized length.
		expect(snapshot?.messages[1]?.role).toBe("assistant");
		expect(snapshot?.messages[1]?.preview).toContain("hi");
		// Tool names extracted from objects and bare strings; unnamed dropped.
		expect(snapshot?.toolNames).toEqual(["read_file", "bash"]);
	});

	it("renders tool call and result content into readable previews", () => {
		const capture = createActiveContextCapture();
		callHook(
			capture,
			makeContext({
				request: {
					messages: [
						{
							role: "assistant",
							content: [
								{
									type: "tool_call",
									name: "bash",
									input: { command: "ls -la" },
								},
							],
						},
						{
							role: "user",
							content: [
								{
									type: "tool_result",
									output: "total 0",
								},
							],
						},
					],
				},
			}),
		);
		const snapshot = capture.get("sub-1");
		expect(snapshot?.messages[0]?.preview).toContain("[tool call: bash]");
		expect(snapshot?.messages[0]?.preview).toContain("ls -la");
		expect(snapshot?.messages[1]?.preview).toContain("[tool result]");
		expect(snapshot?.messages[1]?.preview).toContain("total 0");
	});

	it("windows long message lists with head plus tail", () => {
		const capture = createActiveContextCapture({ maxMessages: 8 });
		const messages = Array.from({ length: 50 }, (_, i) => ({
			role: "user",
			content: `message ${i}`,
		}));
		callHook(capture, makeContext({ request: { messages, tools: [] } }));
		const snapshot = capture.get("sub-1");
		expect(snapshot?.messagesTruncated).toBe(true);
		expect(snapshot?.totalMessages).toBe(50);
		// 5 head + 1 marker + 3 tail = 9 entries for a max of 8.
		expect(snapshot?.messages).toHaveLength(9);
		expect(snapshot?.messages[0]?.preview).toBe("message 0");
		expect(snapshot?.messages[5]?.preview).toContain("omitted");
		expect(snapshot?.messages.at(-1)?.preview).toBe("message 49");
	});

	it("truncates oversized previews to the configured budget", () => {
		const capture = createActiveContextCapture({ maxPreviewChars: 20 });
		callHook(
			capture,
			makeContext({
				request: {
					messages: [{ role: "user", content: "x".repeat(500) }],
				},
			}),
		);
		const snapshot = capture.get("sub-1");
		expect(snapshot?.messages[0]?.preview.length ?? 0).toBeLessThanOrEqual(20);
		// Full content length is preserved separately.
		expect(snapshot?.messages[0]?.contentChars).toBe(500);
	});

	it("keys snapshots per agentId and clears", () => {
		const capture = createActiveContextCapture();
		callHook(capture, makeContext());
		callHook(capture, makeContext({ snapshot: { agentId: "sub-2" } }));
		expect(capture.get("sub-1")).toBeDefined();
		expect(capture.get("sub-2")).toBeDefined();
		capture.clear();
		expect(capture.get("sub-1")).toBeUndefined();
		expect(capture.get("sub-2")).toBeUndefined();
	});

	it("ignores contexts without an agentId and never throws", () => {
		const capture = createActiveContextCapture();
		expect(
			callHook(capture, {
				snapshot: {},
				request: {},
			}),
		).toBeUndefined();
		expect(capture.get("sub-1")).toBeUndefined();
	});

	it("fails soft on malformed payloads", () => {
		const capture = createActiveContextCapture();
		// Malformed shapes must not throw; inspection never breaks the turn.
		expect(() =>
			callHook(capture, {
				snapshot: { agentId: "sub-err" },
				request: {
					messages: [null, undefined, { role: 42, content: () => "x" }],
					tools: undefined,
				},
			} as unknown as AgentBeforeModelContextLike),
		).not.toThrow();
		expect(capture.get("sub-err")).toBeDefined();
	});
});
