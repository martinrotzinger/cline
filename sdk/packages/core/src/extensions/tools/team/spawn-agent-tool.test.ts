import type { AgentConfig } from "@cline/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDelegatedAgentConfigProvider } from "./delegated-agent";
import { createUxVerifierTool } from "./ux-verification";

type AgentExtension = NonNullable<AgentConfig["extensions"]>[number];

const runMock = vi.fn();
const getAgentIdMock = vi.fn(() => "sub-agent-1");
const getConversationIdMock = vi.fn(() => "conv-sub-1");
const agentConstructorSpy = vi.fn();

vi.mock("../../../runtime/orchestration/session-runtime-orchestrator", () => {
	return {
		SessionRuntime: class MockSessionRuntime {
			/**
			 * Mirrors the real SessionRuntime: the store starts from
			 * `config.initialMessages` (M6 context fork seed), so the spawn
			 * tool's run-vs-continue policy sees the same state as in
			 * production.
			 */
			private readonly messages: unknown[];

			constructor(config: unknown) {
				agentConstructorSpy(config);
				const initial = (config as { initialMessages?: unknown[] })
					.initialMessages;
				this.messages = [...(initial ?? [])];
			}

			getAgentId(): string {
				return getAgentIdMock();
			}

			getConversationId(): string {
				return getConversationIdMock();
			}

			subscribeEvents(): () => void {
				return () => {};
			}

			getMessages(): unknown[] {
				return [...this.messages];
			}

			async run(input: string): Promise<unknown> {
				return runMock(input);
			}

			async continue(input: string): Promise<unknown> {
				return runMock(input);
			}
		},
	};
});

describe("createSpawnAgentTool", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("runs UX verification through the existing child runtime and lifecycle", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		const input = {
			task: "Check http://localhost:3000 with the existing browser",
			checklist: [
				{ id: "dialog", steps: ["Click Open"], expected: "Dialog is visible" },
			],
		};
		const observations = JSON.stringify({
			subtitle: "Local browser",
			checks: [
				{
					id: "dialog",
					title: "Dialog opens",
					subtitle: "Modal is visible",
					status: "passed",
					screenshotPath: "/tmp/dialog.png",
				},
			],
		});
		runMock.mockResolvedValue({
			text: observations,
			iterations: 2,
			finishReason: "completed",
			usage: { inputTokens: 11, outputTokens: 7 },
		});
		const onSubAgentStart = vi.fn();
		const onSubAgentEnd = vi.fn();
		const controller = new AbortController();
		const spawn = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
			}),
			onSubAgentStart,
			onSubAgentEnd,
		});
		const result = (await createUxVerifierTool(spawn).execute(input, {
			agentId: "lead",
			iteration: 1,
			signal: controller.signal,
		})) as { text?: string; usage?: unknown };
		const envelope = JSON.parse(result?.text ?? "{}") as {
			summary: string;
		};
		// The worker's observations reach the parent as the envelope summary —
		// returned in full, with references pointing at the archived details.
		expect(envelope.summary).toBe(observations);
		expect(result).toMatchObject({
			usage: { inputTokens: 11, outputTokens: 7 },
		});
		expect(runMock).toHaveBeenCalledWith(JSON.stringify(input));
		// M3.2: the agent gets its own abort controller (per-agent cancel),
		// linked to the parent signal — parent abort still cancels the child,
		// but cancelling the child never cancels the parent or siblings.
		const agentConfig = agentConstructorSpy.mock.calls[0]?.[0] as
			| (AgentConfig & { consumePendingUserMessage?: () => string | undefined })
			| undefined;
		expect(agentConfig).toBeDefined();
		expect(agentConfig?.abortSignal).toBeTruthy();
		expect(agentConfig?.abortSignal).not.toBe(controller.signal);
		expect(typeof agentConfig?.consumePendingUserMessage).toBe("function");
		controller.abort();
		expect(agentConfig?.abortSignal?.aborted).toBe(true);
		expect(onSubAgentStart).toHaveBeenCalledOnce();
		expect(onSubAgentEnd).toHaveBeenCalledWith(
			expect.objectContaining({ result }),
		);
	});

	it("creates a sub-agent, forwards callbacks, and returns normalized output", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockResolvedValue({
			text: "sub-agent result",
			iterations: 2,
			finishReason: "completed",
			usage: { inputTokens: 11, outputTokens: 7 },
		});

		const onSubAgentStart = vi.fn();
		const onSubAgentEnd = vi.fn();
		const createSubAgentTools = vi.fn().mockResolvedValue([]);
		const extensions = [
			{
				name: "sample-ext",
				manifest: { capabilities: ["hooks"] },
				hooks: { onEvent: vi.fn() },
			} as AgentExtension,
		];

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
				extensions,
			}),
			defaultMaxIterations: 4,
			createSubAgentTools,
			onSubAgentStart,
			onSubAgentEnd,
		});

		// Protocol-level guard for oversized single results (never silent).
		expect(tool.resultPolicy).toBe("cache-oversized");

		const output = await tool.execute(
			{
				systemPrompt: "You are focused",
				task: "Do delegated work",
			},
			{
				agentId: "parent-1",
				conversationId: "conv-parent",
				iteration: 3,
			},
		);

		expect(createSubAgentTools).toHaveBeenCalledTimes(1);
		expect(runMock).toHaveBeenCalledWith("Do delegated work");
		expect(onSubAgentStart).toHaveBeenCalledTimes(1);
		expect(onSubAgentEnd).toHaveBeenCalledTimes(1);
		// The parent receives the result envelope — the complete report plus
		// resolvable references (not a clamped excerpt).
		const outputEnvelope = JSON.parse((output as { text: string }).text) as {
			summary: string;
			status: string;
		};
		expect(outputEnvelope).toMatchObject({
			summary: "sub-agent result",
			// M7.2: the runtime's own finish reason is the authority here. A
			// normally finished run ("completed") must not be reported as
			// "incomplete" — that mismatch is what this test used to encode.
			status: "completed",
		});
		expect(output).toMatchObject({
			iterations: 2,
			finishReason: "completed",
			usage: {
				inputTokens: 11,
				outputTokens: 7,
			},
		});
		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				parentAgentId: "parent-1",
				maxIterations: 4,
				extensions,
			}),
		);
		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.not.objectContaining({
				prepareTurn: expect.anything(),
			}),
		);
	});

	it("passes extension hooks through delegated config", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockResolvedValue({
			text: "sub-agent result",
			iterations: 1,
			finishReason: "completed",
			usage: { inputTokens: 1, outputTokens: 1 },
		});

		const extensions = [
			{
				name: "before-start-ext",
				manifest: {
					capabilities: ["hooks"],
				},
				hooks: { beforeModel: vi.fn() },
			} as AgentExtension,
		];

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
				extensions,
			}),
			subAgentTools: [],
		});

		await tool.execute(
			{
				systemPrompt: "You are focused",
				task: "Do delegated work",
			},
			{
				agentId: "parent-1",
				conversationId: "conv-parent",
				iteration: 3,
			},
		);

		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				extensions,
			}),
		);
	});

	it("propagates sub-agent errors and still reports onSubAgentEnd", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockRejectedValue(new Error("sub-agent failed"));
		const onSubAgentEnd = vi.fn();

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
			}),
			subAgentTools: [],
			onSubAgentEnd,
		});

		await expect(
			tool.execute(
				{
					systemPrompt: "System",
					task: "Fail task",
				},
				{
					agentId: "parent-2",
					conversationId: "conv-parent",
					iteration: 1,
				},
			),
		).rejects.toThrow("sub-agent failed");

		expect(onSubAgentEnd).toHaveBeenCalledTimes(1);
		expect(onSubAgentEnd).toHaveBeenCalledWith(
			expect.objectContaining({
				parentAgentId: "parent-2",
				error: expect.any(Error),
			}),
		);
	});

	it("leaves maxIterations unset when neither input nor default is provided", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockResolvedValue({
			text: "sub-agent result",
			iterations: 1,
			finishReason: "completed",
			usage: { inputTokens: 1, outputTokens: 1 },
		});

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
			}),
			subAgentTools: [],
		});

		await tool.execute(
			{
				systemPrompt: "System",
				task: "Do task",
			},
			{
				agentId: "parent-3",
				conversationId: "conv-parent",
				iteration: 1,
			},
		);

		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				maxIterations: undefined,
			}),
		);
	});

	it("appends workspace metadata for cline sub-agents when missing", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockResolvedValue({
			text: "ok",
			iterations: 1,
			finishReason: "completed",
			usage: { inputTokens: 1, outputTokens: 1 },
		});

		const workspaceMetadata = `# Workspace Configuration
{
  "workspaces": {
    "/repo/demo": {
      "hint": "demo"
    }
  }
}`;

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "cline",
				modelId: "anthropic/claude-sonnet-4.6",
				cwd: "/repo/demo",
				workspaceMetadata,
			}),
			subAgentTools: [],
		});

		await tool.execute(
			{
				systemPrompt: "You are a specialist teammate.",
				task: "Investigate module boundaries",
			},
			{
				agentId: "parent-4",
				conversationId: "conv-parent",
				iteration: 1,
			},
		);

		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				systemPrompt: expect.stringContaining(workspaceMetadata),
			}),
		);
	});

	it("does not duplicate workspace metadata for cline sub-agents", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockResolvedValue({
			text: "ok",
			iterations: 1,
			finishReason: "completed",
			usage: { inputTokens: 1, outputTokens: 1 },
		});

		const inputSystemPrompt = `You are a specialist teammate.

# Workspace Configuration
{
  "workspaces": {
    "/repo/demo": {
      "hint": "demo"
    }
  }
}`;

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "cline",
				modelId: "anthropic/claude-sonnet-4.6",
				cwd: "/repo/demo",
				workspaceMetadata: "# Workspace Configuration\n{}",
			}),
			subAgentTools: [],
		});

		await tool.execute(
			{
				systemPrompt: inputSystemPrompt,
				task: "Investigate module boundaries",
			},
			{
				agentId: "parent-5",
				conversationId: "conv-parent",
				iteration: 1,
			},
		);

		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				// Workspace metadata is not duplicated; the result contract is
				// appended after the (deduplicated) prompt.
				systemPrompt: expect.stringContaining(inputSystemPrompt),
			}),
		);
		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.not.objectContaining({
				systemPrompt: expect.stringContaining(
					`${inputSystemPrompt}${inputSystemPrompt}`,
				),
			}),
		);
	});

	it("resolves connection settings lazily at execution time", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockResolvedValue({
			text: "ok",
			iterations: 1,
			finishReason: "completed",
			usage: { inputTokens: 1, outputTokens: 1 },
		});

		const configProvider = createDelegatedAgentConfigProvider({
			providerId: "cline",
			modelId: "stale-model",
			apiKey: "oauth-access-old",
			temperature: 0.3,
		});
		const updateConnectionDefaults = vi.spyOn(
			configProvider,
			"updateConnectionDefaults",
		);
		configProvider.updateConnectionDefaults({
			apiKey: "oauth-access-new",
			modelId: "updated-model",
		});

		const tool = createSpawnAgentTool({
			configProvider,
			subAgentTools: [],
		});

		await tool.execute(
			{
				systemPrompt: "System",
				task: "Do task",
			},
			{
				agentId: "parent-6",
				conversationId: "conv-parent",
				iteration: 1,
			},
		);

		expect(updateConnectionDefaults).toHaveBeenCalledTimes(1);
		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				apiKey: "oauth-access-new",
				modelId: "updated-model",
				temperature: 0.3,
			}),
		);
	});
});

describe("createSpawnAgentTool — M6 context strategy", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	const okRun = () => {
		runMock.mockResolvedValue({
			text: "worker report",
			iterations: 1,
			finishReason: "completed",
			usage: { inputTokens: 5, outputTokens: 3 },
		});
	};

	it("fork: seeds the parent context, reuses the parent system prompt, and skips context preparation", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		okRun();
		const seedMessages = [
			{ id: "u1", role: "user", content: "parent context" },
		] as never;
		const prepareContext = vi.fn();
		const prepareContextFork = vi.fn().mockReturnValue({
			seedMessages,
			systemPrompt: "PARENT COMPOSED PROMPT",
			warnings: ["fork: compaction projection applied to the worker seed"],
		});

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
			}),
			subAgentTools: [],
			contextStrategy: () => "fork",
			prepareContextFork,
			prepareContext,
		});

		const output = (await tool.execute(
			{ systemPrompt: "You are a reviewer", task: "Review the parser" },
			{
				agentId: "parent-1",
				conversationId: "conv-parent",
				iteration: 1,
			},
		)) as {
			contextStrategy?: {
				requested: string;
				used: string;
				warnings: string[];
			};
		};

		// §1: fork is attempted, and a successful fork never triggers the
		// context-preparation pipeline.
		expect(prepareContextFork).toHaveBeenCalledTimes(1);
		expect(prepareContext).not.toHaveBeenCalled();
		// §2: verbatim parent system prompt + snapshot seed → prefix identity.
		const agentConfig = agentConstructorSpy.mock.calls[0]?.[0] as AgentConfig;
		expect(agentConfig.systemPrompt).toBe("PARENT COMPOSED PROMPT");
		expect(agentConfig.initialMessages).toEqual(seedMessages);
		// §2: worker framing (role + task + result contract) rides in the task
		// AFTER the shared prefix, never in the system prompt.
		const workerTask = runMock.mock.calls[0]?.[0] as string;
		expect(
			workerTask.startsWith("You are a reviewer\n\nReview the parser"),
		).toBe(true);
		expect(workerTask).toContain("# Result contract");
		expect(output.contextStrategy).toEqual({
			requested: "fork",
			used: "fork",
			warnings: ["fork: compaction projection applied to the worker seed"],
		});
	});

	it("fork failure falls back to the package pipeline before any worker action (§5 class 1)", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		okRun();
		const prepareContextFork = vi.fn(() => {
			throw new Error("projection-failed: stale sidecar");
		});
		const prepareContext = vi.fn().mockReturnValue({
			workerTask: "PACKAGED TASK",
			mode: "package",
			warnings: ["prepared"],
		});

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
			}),
			subAgentTools: [],
			contextStrategy: () => "fork",
			prepareContextFork,
			prepareContext,
		});

		const output = (await tool.execute(
			{ systemPrompt: "System", task: "Do task" },
			{
				agentId: "parent-1",
				conversationId: "conv-parent",
				iteration: 1,
			},
		)) as {
			contextStrategy?: {
				requested: string;
				used: string;
				warnings: string[];
			};
		};

		// The fallback happens BEFORE the worker exists: package preparation
		// runs, and the worker starts from an empty conversation (no seed,
		// no system-prompt override) — never a partial fork, never a retry.
		expect(prepareContext).toHaveBeenCalledTimes(1);
		const agentConfig = agentConstructorSpy.mock.calls[0]?.[0] as AgentConfig;
		expect(agentConfig.initialMessages).toBeUndefined();
		expect(runMock).toHaveBeenCalledWith("PACKAGED TASK");
		expect(output.contextStrategy).toEqual({
			requested: "fork",
			used: "package",
			warnings: [
				expect.stringContaining(
					"context fork unavailable: projection-failed: stale sidecar",
				),
			],
		});
	});

	it("package strategy never attempts a fork and keeps the M3.1 pipeline unchanged", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		okRun();
		const prepareContextFork = vi.fn();
		const prepareContext = vi.fn().mockReturnValue({
			workerTask: "PACKAGED TASK",
			mode: "package",
			warnings: [],
		});

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
			}),
			subAgentTools: [],
			contextStrategy: () => "package",
			prepareContextFork,
			prepareContext,
		});

		const output = (await tool.execute(
			{ systemPrompt: "System", task: "Do task" },
			{
				agentId: "parent-1",
				conversationId: "conv-parent",
				iteration: 1,
			},
		)) as {
			contextStrategy?: {
				requested: string;
				used: string;
				warnings: string[];
			};
		};

		expect(prepareContextFork).not.toHaveBeenCalled();
		expect(prepareContext).toHaveBeenCalledTimes(1);
		expect(runMock).toHaveBeenCalledWith("PACKAGED TASK");
		const agentConfig = agentConstructorSpy.mock.calls[0]?.[0] as AgentConfig;
		expect(agentConfig.initialMessages).toBeUndefined();
		// The package worker keeps its wrapper subagent prompt (result
		// contract appended by buildSubAgentSystemPrompt) — fork untouched.
		expect(agentConfig.systemPrompt).toContain("# Result contract");
		expect(output.contextStrategy).toEqual({
			requested: "package",
			used: "package",
			warnings: [],
		});
	});

	it("reads the strategy per delegation so a change applies to new spawns only (§7)", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		okRun();
		const seedMessages = [{ id: "u1", role: "user", content: "seed" }] as never;
		let strategy: "fork" | "package" = "fork";
		const prepareContextFork = vi.fn().mockReturnValue({
			seedMessages,
			systemPrompt: "PARENT COMPOSED PROMPT",
			warnings: [],
		});

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
			}),
			subAgentTools: [],
			contextStrategy: () => strategy,
			prepareContextFork,
		});

		await tool.execute(
			{ systemPrompt: "System", task: "First task" },
			{ agentId: "parent-1", conversationId: "conv", iteration: 1 },
		);
		const firstConfig = agentConstructorSpy.mock.calls[0]?.[0] as AgentConfig;
		expect(firstConfig.initialMessages).toEqual(seedMessages);

		// The user runs `/context-strategy package`: the NEXT spawn reads the
		// new value; the already-created worker above is never reconfigured.
		strategy = "package";
		await tool.execute(
			{ systemPrompt: "System", task: "Second task" },
			{ agentId: "parent-1", conversationId: "conv", iteration: 2 },
		);
		const secondConfig = agentConstructorSpy.mock.calls[1]?.[0] as AgentConfig;
		expect(secondConfig.initialMessages).toBeUndefined();
		expect(runMock).toHaveBeenNthCalledWith(
			1,
			expect.stringContaining("First task"),
		);
		expect(runMock).toHaveBeenNthCalledWith(2, "Second task");
	});
});
