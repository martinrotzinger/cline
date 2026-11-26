import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextPackageStore } from "../../context/kline/context-package";
import { createKlineContextStore } from "../../context/kline/kline-store";
import type { KlineContextStore } from "../../context/kline/types";
import type { MessageWithMetadata } from "@cline/shared";

/**
 * Mock the SessionRuntime orchestrator so delegated agents are scripted.
 * The captured `run()` executes a per-test script that can invoke the
 * context agent's tools (e.g. save_context_package) like a real model would.
 */
type CapturedConfig = {
	tools: Array<{
		name: string;
		execute: (
			input: unknown,
			context: unknown,
		) => Promise<{ text?: string }>;
	}>;
};
const capturedConfigs: CapturedConfig[] = [];
let runScript:
	| ((tools: CapturedConfig["tools"]) => Promise<string>)
	| undefined;

vi.mock(
	"../../../runtime/orchestration/session-runtime-orchestrator",
	() => {
		return {
			SessionRuntime: class MockSessionRuntime {
				constructor(config: unknown) {
					capturedConfigs.push(config as unknown as CapturedConfig);
				}

				getAgentId(): string {
					return "ctx-agent-1";
				}

				getConversationId(): string {
					return "conv-ctx-1";
				}

				subscribeEvents(): () => void {
					return () => {};
				}

				async run(): Promise<{
					text: string;
					iterations: number;
					finishReason: string;
					usage: { inputTokens: number; outputTokens: number };
				}> {
					const config = capturedConfigs[capturedConfigs.length - 1];
					const text = runScript
						? await runScript(config.tools)
						: "done";
					return {
						text,
						iterations: 1,
						finishReason: "completed",
						usage: { inputTokens: 10, outputTokens: 5 },
					};
				}
			},
		};
	},
);

function userMessage(id: string, text: string): MessageWithMetadata {
	return { id, role: "user", content: text, ts: 1_700_000_000_000 } as never;
}

describe("kline context preparation", () => {
	let rootDir: string;
	let store: KlineContextStore;

	beforeEach(() => {
		rootDir = mkdtempSync(join(tmpdir(), "kline-ctxprep-"));
		store = createKlineContextStore({ sessionId: "sess-1", rootDir });
		capturedConfigs.length = 0;
		runScript = undefined;
	});

	afterEach(() => {
		rmSync(rootDir, { recursive: true, force: true });
	});

	it("persists parent history incrementally (no transcript duplication)", async () => {
		const { ParentHistorySnapshotter } = await import(
			"./context-preparation.js"
		);
		const snapshotter = new ParentHistorySnapshotter(store, "parent-1");
		const first = await snapshotter.ensureSnapshot([
			userMessage("m1", "decision: keep cameras out of core"),
			userMessage("m2", "build uses bun"),
		]);
		expect(first.records).toHaveLength(2);
		const second = await snapshotter.ensureSnapshot([
			userMessage("m1", "decision: keep cameras out of core"),
			userMessage("m2", "build uses bun"),
			userMessage("m3", "deploy target is staging"),
			userMessage("m4", "review gate required"),
		]);
		expect(second.records).toHaveLength(2);
		const all = await snapshotter.readAllRecords();
		expect(all).toHaveLength(4);
		// No-op re-run: nothing new is persisted.
		const third = await snapshotter.ensureSnapshot([
			userMessage("m1", "decision: keep cameras out of core"),
			userMessage("m2", "build uses bun"),
			userMessage("m3", "deploy target is staging"),
			userMessage("m4", "review gate required"),
		]);
		expect(third.records).toHaveLength(0);
		expect((await snapshotter.readAllRecords()).length).toBe(4);
	});

	it("search_history finds messages and returns resolvable references", async () => {
		const { createHistorySearchTool, ParentHistorySnapshotter } =
			await import("./context-preparation.js");
		await store.originals.persistMessages("parent-1", [
			userMessage("m0", "The staging deploy needs the healthcheck flag"),
		]);
		const snapshotter = new ParentHistorySnapshotter(store, "parent-1");
		await snapshotter.ensureSnapshot([
			userMessage("m2", "Banco build fails on missing native deps"),
		]);
		const tool = createHistorySearchTool({
			snapshotter,
			getMessages: () => [
				userMessage("m2", "Banco build fails on missing native deps"),
			],
			klineRootDir: store.rootDir,
		});
		const context = { agentId: "parent-1", iteration: 1 };
		const result = (await tool.execute({ query: "healthcheck" } as never, context)) as {
			text: string;
		};
		expect(result.text).toContain("1 match(es)");
		const ref = /kline:\/\/original\/[^ )]+/.exec(result.text)?.[0];
		expect(ref).toBeDefined();
		const resolved = await store.originals.resolveRef(ref as string);
		expect(resolved).toBeDefined();
		// Regex form works too.
		const regexResult = (await tool.execute(
			{ query: "/missing native/" } as never,
			context,
		)) as { text: string };
		expect(regexResult.text).toContain("1 match(es)");
	});

	it("save_context_package rejects invented references and accepts validated ones", async () => {
		const { createSaveContextPackageTool } = await import(
			"./context-preparation.js"
		);
		const [record] = await store.originals.persistMessages("parent-1", [
			userMessage("m1", "original evidence"),
		]);
		const saved: string[] = [];
		const tool = createSaveContextPackageTool({
			store,
			parentTaskId: "sess-1",
			objective: "Fix build",
			mandatory: { bindingDecisions: ["bun only"] },
			onPackage: (pkg) => saved.push(pkg.taskId),
		});
		const context = { agentId: "ctx", iteration: 1 };
		const rejected = (await tool.execute(
			{
				relevant_context: [
					{
						title: "evidence",
						body: "x",
						references: ["kline://original/parent-1/s9999#L1"],
					},
				],
				decisions: [],
				constraints: [],
				unresolved_questions: [],
			} as never,
			context,
		)) as { text: string };
		expect(rejected.text).toContain("do not resolve");
		expect(saved).toHaveLength(0);
		const accepted = (await tool.execute(
			{
				relevant_context: [
					{
						title: "evidence",
						body: "Native deps must be prebuilt.",
						references: [record.ref],
					},
				],
				decisions: [
					{ title: "toolchain", body: "bun only", references: [] },
				],
				constraints: [],
				unresolved_questions: ["which node version?"],
			} as never,
			context,
		)) as { text: string };
		expect(accepted.text).toContain("Context package saved");
		expect(saved).toHaveLength(1);
		const pkg = new ContextPackageStore(rootDir).load(saved[0]);
		expect(pkg?.references).toEqual([record.ref]);
		expect(pkg?.mandatory.bindingDecisions).toEqual(["bun only"]);
		expect(pkg?.unresolvedQuestions).toEqual(["which node version?"]);
	});
	it("runContextPreparation completes when the agent saves a package", async () => {
		const { runContextPreparation } = await import(
			"./context-preparation.js"
		);
		const { createDelegatedAgentConfigProvider } = await import(
			"./delegated-agent.js"
		);
		const [record] = await store.originals.persistMessages("parent-1", [
			userMessage("m1", "prior decision: queue writes are idempotent"),
		]);
		runScript = async (tools) => {
			const save = tools.find(
				(tool) => tool.name === "save_context_package",
			);
			expect(save).toBeDefined();
			await save?.execute(
				{
					relevant_context: [
						{
							title: "idempotency",
							body: "Queue writes are idempotent per span id.",
							references: [record.ref],
						},
					],
					decisions: [],
					constraints: [],
					unresolved_questions: [],
				},
				{ agentId: "ctx-agent-1", iteration: 1 },
			);
			return "package saved";
		};
		const outcome = await runContextPreparation({
			task: "Extend the queue module",
			parentTaskId: "sess-1",
			parentAgentId: "parent-1",
			store,
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock",
				cwd: "/repo",
			}),
			getParentMessages: () => [
				userMessage("m1", "prior decision: queue writes are idempotent"),
			],
			fileTools: [],
		});
		expect(outcome.status).toBe("completed");
		expect(outcome.package?.taskId).toMatch(/^cp_/);
		expect(outcome.package?.mandatory.workingDirectory).toBe("/repo");
		// Package persisted on disk.
		expect(
			existsSync(
				join(
					rootDir,
					"context-packages",
					`${outcome.package?.taskId}.json`,
				),
			),
		).toBe(true);
	});

	it("failed preparation is persisted and reported, never faked", async () => {
		const { runContextPreparation } = await import(
			"./context-preparation.js"
		);
		const { createDelegatedAgentConfigProvider } = await import(
			"./delegated-agent.js"
		);
		runScript = async () => "I decided the context is fine.";
		const outcome = await runContextPreparation({
			task: "Deploy to staging",
			parentTaskId: "sess-1",
			parentAgentId: "parent-1",
			store,
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock",
			}),
			getParentMessages: () => [],
			fileTools: [],
		});
		expect(outcome.status).toBe("failed");
		expect(outcome.error).toContain("save_context_package");
		expect(outcome.warnings[0]).toContain("context preparation failed");
		// Failure record persisted (controlled fallback provenance).
		const files = readdirSync(join(rootDir, "context-packages"));
		expect(files.some((name) => name.endsWith(".failed.json"))).toBe(true);
	});

	it("self-retrieval mode short-circuits without a context agent", async () => {
		const { runContextPreparation } = await import(
			"./context-preparation.js"
		);
		const { createDelegatedAgentConfigProvider } = await import(
			"./delegated-agent.js"
		);
		const outcome = await runContextPreparation({
			task: "t",
			parentTaskId: "sess-1",
			parentAgentId: "parent-1",
			store,
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock",
			}),
			getParentMessages: () => [],
			fileTools: [],
			mode: "self-retrieval",
		});
		expect(outcome.status).toBe("disabled");
		expect(capturedConfigs).toHaveLength(0);
	});

	it("fallback task text carries the failure reason explicitly", async () => {
		const { buildSelfRetrievalTask } = await import(
			"./context-preparation.js"
		);
		const text = buildSelfRetrievalTask({
			task: "Build and deploy",
			fallbackReason: "context agent produced no package",
		});
		expect(text).toContain("Build and deploy");
		expect(text).toContain("context agent produced no package");
		expect(text).toContain("self-retrieval mode");
	});
});
