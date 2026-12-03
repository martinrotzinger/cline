/**
 * Reusable spawn_agent tool for delegating tasks to sub-agents.
 */

import {
	type AgentConfig,
	type AgentEvent,
	type AgentHooks,
	type AgentResult,
	type AgentTool,
	type AgentToolContext,
	type BasicLogger,
	createTool,
	type HookErrorMode,
	type ITelemetryService,
	type MessageWithMetadata,
	type ToolApprovalRequest,
	type ToolApprovalResult,
	type ToolPolicy,
	zodToJsonSchema,
} from "@cline/shared";
import { z } from "zod";
import {
	type GlobalContextStrategy,
	readContextStrategyGlobally,
} from "../../../services/global-settings";
import type { ContextPreparationMode } from "./context-preparation";
import {
	createDelegatedAgent,
	createDelegatedAgentRunControl,
	createSubAgentMessageQueue,
	type DelegatedAgentConfigProvider,
	type SubAgentControl,
} from "./delegated-agent";
import { SUBAGENT_RESULT_CONTRACT } from "./subagent-prompts";
import {
	type BuildSubAgentResultEnvelopeInput,
	buildSubAgentResultEnvelope,
	type SubAgentResultEnvelope,
} from "./subagent-result";

// Re-exported for host/registry convenience (M3.2 subagent observability).
export type { SubAgentControl } from "./delegated-agent";

type AgentExtension = NonNullable<AgentConfig["extensions"]>[number];
type AgentFinishReason = AgentResult["finishReason"];

export const SpawnAgentInputSchema = z.object({
	systemPrompt: z
		.string()
		.describe("System prompt defining the sub-agent's behavior"),
	task: z.string().describe("Task for the sub-agent to complete"),
});

export type SpawnAgentInput = z.infer<typeof SpawnAgentInputSchema>;

/**
 * Result of the optional context-preparation step (M3.1, variant B). When
 * preparation fails, the hook returns a fallback (`mode:
 * "self-retrieval"`) with the failure in `warnings` — never a fake package.
 */
export interface PreparedWorkerContext {
	/** Rendered initial task for the worker (mandatory block + package). */
	workerTask: string;
	packageId?: string;
	mode: ContextPreparationMode;
	warnings: string[];
	/**
	 * Id of the context agent that prepared the package (M3.2). Lets the UI
	 * bind a second inspector to the preparation agent's own transcript.
	 */
	contextSubAgentId?: string;
}

/**
 * Result of the context-fork step (M6): the parent's effective context at
 * delegation time, ready to seed the worker (§2). Computed BEFORE any worker
 * exists — when it cannot be computed, the delegation falls back to the
 * `package` strategy (§5 class 1), never to a partial fork.
 */
export interface PreparedContextFork {
	/** Deep-cloned parent context (post-compaction projection) seed. */
	seedMessages: MessageWithMetadata[];
	/** The parent's composed system prompt, verbatim (prefix identity). */
	systemPrompt: string;
	/** Provenance notes recorded on the output (e.g. projection applied). */
	warnings: string[];
}

export interface SpawnAgentOutput {
	/**
	 * The parent-facing result: a JSON result envelope
	 * (SubAgentResultEnvelope) carrying the subagent's complete report plus
	 * resolvable references. Oversized single results are bounded at the
	 * protocol layer by the cache-oversized result policy — never silently.
	 */
	text: string;
	iterations: number;
	finishReason: AgentFinishReason;
	usage: {
		inputTokens: number;
		outputTokens: number;
	};
	/** Structured envelope (same content as `text`). */
	envelope?: SubAgentResultEnvelope;
	/** Context-preparation provenance (variant B/C) for parent and UI. */
	contextPreparation?: {
		status: "completed" | "failed" | "skipped" | "disabled";
		mode: ContextPreparationMode;
		packageId?: string;
		warnings: string[];
	};
	/** M6 context-strategy provenance for this delegation (§1/§7). */
	contextStrategy?: {
		/** Persisted strategy at spawn time (read per delegation). */
		requested: GlobalContextStrategy;
		/** Actually used; `package` after a controlled fork fallback. */
		used: GlobalContextStrategy;
		warnings: string[];
	};
}

export interface SubAgentStartContext {
	subAgentId: string;
	conversationId: string;
	parentAgentId: string;
	input: SpawnAgentInput;
	/**
	 * Agent role in the delegation pipeline (M3.3 observability): the context
	 * agent prepares packages, the worker executes the task.
	 */
	role?: "context" | "worker";
	/** Persisted context package handed to the worker (variant B). */
	contextPackageId?: string;
}

export interface SubAgentEndContext {
	subAgentId: string;
	conversationId: string;
	parentAgentId: string;
	input: SpawnAgentInput;
	result?: SpawnAgentOutput;
	agentResult?: AgentResult;
	error?: Error;
	role?: "context" | "worker";
	contextPackageId?: string;
}

// SubAgentControl is defined in `delegated-agent.ts` (canonical home, shared
// with the context-preparation step) and imported/re-exported above.

export interface SpawnAgentToolConfig {
	configProvider: DelegatedAgentConfigProvider;
	defaultMaxIterations?: number;
	subAgentTools?: AgentTool[];
	createSubAgentTools?: (
		input: SpawnAgentInput,
		context: AgentToolContext,
	) => AgentTool[] | Promise<AgentTool[]>;
	onSubAgentEvent?: (event: AgentEvent) => void;
	/**
	 * Lifecycle hooks forwarded to spawned sub-agent runs.
	 */
	hooks?: AgentHooks;
	/**
	 * Extension list forwarded to spawned sub-agent runs.
	 */
	extensions?: AgentExtension[];
	/**
	 * Error handling mode for forwarded lifecycle hooks.
	 */
	hookErrorMode?: HookErrorMode;
	/**
	 * Called after a sub-agent instance is created and before it starts running.
	 * Errors are ignored so lifecycle observers cannot break task execution.
	 */
	onSubAgentStart?: (context: SubAgentStartContext) => void | Promise<void>;
	/**
	 * Called once a sub-agent run finishes (success or error).
	 * Errors are ignored so lifecycle observers cannot break task execution.
	 */
	onSubAgentEnd?: (context: SubAgentEndContext) => void | Promise<void>;
	/**
	 * Optional per-tool policy for spawned sub-agents.
	 */
	toolPolicies?: Record<string, ToolPolicy>;
	/**
	 * Optional approval callback for spawned sub-agent tool calls.
	 */
	requestToolApproval?: (
		request: ToolApprovalRequest,
	) => Promise<ToolApprovalResult> | ToolApprovalResult;
	/**
	 * Optional logger forwarded to spawned sub-agent runs.
	 */
	logger?: BasicLogger;
	telemetry?: ITelemetryService;
	/**
	 * Factory for an optional kline consolidator, invoked once per successful
	 * run with the subagent identity. Return undefined to skip consolidation
	 * (e.g. when the kline strategy is not enabled). Failures inside the
	 * consolidator never fail the tool — they become envelope warnings.
	 */
	consolidatorFactory?: (input: {
		subAgentId: string;
		conversationId: string;
		parentAgentId: string;
		task: string;
	}) => BuildSubAgentResultEnvelopeInput["consolidator"] | undefined;
	/**
	 * Optional context-preparation step (M3.1, variant B): runs before the
	 * worker and returns the rendered worker task (mandatory facts + context
	 * package). Returning undefined or throwing degrades to variant C
	 * (worker self-retrieval) with the failure recorded in the output —
	 * never a fake package.
	 */
	prepareContext?: (input: {
		task: string;
		input: SpawnAgentInput;
		context: AgentToolContext;
	}) =>
		| Promise<PreparedWorkerContext | undefined>
		| PreparedWorkerContext
		| undefined;
	/**
	 * Context-fork step (M6 §2): returns the parent's effective context for
	 * a `fork`-strategy delegation. Returning undefined or throwing records
	 * the reason and falls back to the `package` pipeline before any worker
	 * action exists (§5 class 1). Only called when the persisted strategy is
	 * `fork` — `package` skips it entirely, and a successful fork skips
	 * `prepareContext` (§1: no mandatory preparation call at fork).
	 */
	prepareContextFork?: (input: {
		task: string;
		input: SpawnAgentInput;
		context: AgentToolContext;
	}) =>
		| Promise<PreparedContextFork | undefined>
		| PreparedContextFork
		| undefined;
	/**
	 * Strategy resolver read per spawn (M6 §7). Defaults to the persisted
	 * global setting; injectable for tests.
	 */
	contextStrategy?: () => GlobalContextStrategy;
	/**
	 * Called once per spawned subagent (workers and, via the preparation
	 * step, context agents) with its live control handle (M3.2). The host
	 * keeps it in a registry so user messages and cancellation can be
	 * routed to the exact agent. Callbacks are best-effort: errors are
	 * swallowed and never affect the delegated run.
	 */
	onSubAgentControl?: (control: SubAgentControl) => void;
	/** Called when a previously registered subagent control has finished. */
	onSubAgentControlClosed?: (subAgentId: string) => void;
}

/**
 * Assemble the fork worker's first task message (M6 §2/§4). The worker's
 * system prompt is the parent's composed prompt verbatim (cache identity),
 * so the spawn role prompt and the result contract are carried HERE — they
 * belong to the forked tail, never to the shared prefix. Plain text
 * concatenation: no additional LLM summarization step is introduced.
 */
function buildForkWorkerTask(input: {
	rolePrompt: string;
	task: string;
}): string {
	const rolePrompt = input.rolePrompt.trim();
	const task = input.task.trim();
	const body = [rolePrompt, task]
		.filter((part) => part.length > 0)
		.join("\n\n");
	return `${body}${SUBAGENT_RESULT_CONTRACT}`;
}

/**
 * Create a spawn_agent tool that can run a delegated task with a focused sub-agent.
 */
export function createSpawnAgentTool(
	config: SpawnAgentToolConfig,
): AgentTool<SpawnAgentInput, SpawnAgentOutput> {
	return createTool<SpawnAgentInput, SpawnAgentOutput>({
		name: "spawn_agent",
		executionMode: "parallel",
		// Protocol-level context-window guard, not an information limit: if a
		// single result is oversized, the core sends the model a bounded,
		// explicitly marked preview plus a reloadable cline://cache/... URI,
		// while the full result stays in conversation history (for kline
		// compaction to consolidate) and remains recoverable via read_files.
		resultPolicy: "cache-oversized",
		description: `Spawn a sub-agent with custom instructions for a specialized task. Waits for the sub-agent to finish and returns its result before your next step.`,
		inputSchema: zodToJsonSchema(SpawnAgentInputSchema),
		execute: async (input, context) => {
			// M6 §1/§7: the context strategy is read PER delegation, so
			// /context-strategy applies to new delegations only and stays
			// independent of the delegation mode. `fork` computes the parent's
			// effective context BEFORE any worker exists; if it cannot be
			// built, the controlled fallback (§5 class 1) runs the package
			// pipeline below — never a partial fork, never a retry.
			const requestedStrategy =
				config.contextStrategy?.() ?? readContextStrategyGlobally();
			let fork: PreparedContextFork | undefined;
			const forkWarnings: string[] = [];
			if (requestedStrategy === "fork") {
				let forkError: string | undefined;
				if (config.prepareContextFork) {
					try {
						fork = await config.prepareContextFork({
							task: input.task,
							input,
							context,
						});
					} catch (error) {
						forkError = error instanceof Error ? error.message : String(error);
					}
				}
				if (!fork) {
					forkWarnings.push(
						`context fork unavailable${forkError ? `: ${forkError}` : ""} — using the package strategy`,
					);
				}
			}
			// Context preparation (variant B) runs before the worker is created:
			// one step per delegated task, never per tool call. Skipped entirely
			// when the fork succeeded (§1: no mandatory preparation call at fork).
			let prepared: PreparedWorkerContext | undefined;
			let contextPreparation: SpawnAgentOutput["contextPreparation"];
			if (!fork && config.prepareContext) {
				try {
					prepared = await config.prepareContext({
						task: input.task,
						input,
						context,
					});
					contextPreparation = prepared
						? {
								status: prepared.mode === "package" ? "completed" : "disabled",
								mode: prepared.mode,
								packageId: prepared.packageId,
								warnings: prepared.warnings,
							}
						: undefined;
				} catch (error) {
					// Controlled fallback to variant C — clearly recorded, never
					// pretending the package exists.
					const message =
						error instanceof Error ? error.message : String(error);
					contextPreparation = {
						status: "failed",
						mode: "self-retrieval",
						warnings: [`context preparation failed: ${message}`],
					};
				}
			}
			const tools = config.createSubAgentTools
				? await config.createSubAgentTools(input, context)
				: (config.subAgentTools ?? []);

			// Per-agent cancellation + user-message injection (M3.2): each
			// subagent gets its own AbortController linked to the parent
			// signal (parent abort still cancels the child), plus a queue
			// consumed at the agent's model-request boundaries — a message
			// never reaches the parent and never interrupts a running tool.
			const agentAbortController = new AbortController();
			const onParentAbort = () =>
				agentAbortController.abort(context.signal?.reason);
			if (context.signal) {
				if (context.signal.aborted) {
					onParentAbort();
				} else {
					context.signal.addEventListener("abort", onParentAbort, {
						once: true,
					});
				}
			}

			// M6 §1/§2: a forked worker inherits the parent's effective context
			// (seed + verbatim composed system prompt); ALL worker-scoped
			// framing — role prompt and result contract — rides in the task
			// text, after the shared cache prefix. Non-fork delegations keep
			// the M3.1 package rendering (or the raw task) exactly as before.
			const workerTask = fork
				? buildForkWorkerTask({
						rolePrompt: input.systemPrompt,
						task: input.task,
					})
				: (prepared?.workerTask ?? input.task);
			const strategyProvenance: SpawnAgentOutput["contextStrategy"] = {
				requested: requestedStrategy,
				used: fork ? "fork" : "package",
				warnings: [...forkWarnings, ...(fork?.warnings ?? [])],
			};
			// The message queue must exist before the agent: its `drain`
			// becomes the agent's `consumePendingUserMessage` (model-request
			// boundary injection), while the control writes into it.
			const messageQueue = createSubAgentMessageQueue();
			const subAgent = createDelegatedAgent({
				kind: "subagent",
				prompt: input.systemPrompt,
				configProvider: config.configProvider,
				tools,
				maxIterations: config.defaultMaxIterations,
				parentAgentId: context.agentId,
				abortSignal: agentAbortController.signal,
				onEvent: config.onSubAgentEvent,
				hookErrorMode: config.hookErrorMode,
				toolPolicies: config.toolPolicies,
				requestToolApproval: config.requestToolApproval,
				consumePendingUserMessage: messageQueue.drain,
				...(fork
					? {
							initialMessages: fork.seedMessages,
							systemPromptOverride: fork.systemPrompt,
						}
					: {}),
			});
			const subAgentId = subAgent.getAgentId();
			const conversationId = subAgent.getConversationId();
			const parentAgentId = context.agentId;
			const runControl = createDelegatedAgentRunControl({
				agent: subAgent,
				messageQueue,
				subAgentId,
				conversationId,
				parentAgentId,
				role: "worker",
				task: workerTask,
				abortController: agentAbortController,
			});
			const { control } = runControl;
			if (config.onSubAgentControl) {
				try {
					config.onSubAgentControl(control);
				} catch {
					// Best-effort observer callback.
				}
			}
			// Bind the UI's spawn_agent tool-call entry to this subagent's
			// identity (role, context package) via a tool progress update.
			try {
				context.emitUpdate?.({
					kind: "identity",
					subAgentId,
					conversationId,
					role: "worker",
					contextPackageId: prepared?.packageId,
					...(prepared?.contextSubAgentId
						? { contextSubAgentId: prepared.contextSubAgentId }
						: {}),
					workerTask,
					contextStrategy: strategyProvenance.used,
				});
			} catch {
				// Observability must never break the delegation.
			}
			if (config.onSubAgentStart) {
				try {
					await config.onSubAgentStart({
						subAgentId,
						conversationId,
						parentAgentId,
						input,
						role: "worker",
						contextPackageId: prepared?.packageId,
					});
				} catch {
					// Best-effort observer callback.
				}
			}
			try {
				// M6 §2: a fork-seeded worker's store already holds the parent's
				// effective context. `run()` starts a BLANK assignment — it
				// resets the conversation (fresh run semantics), which would
				// destroy the fork seed before the task message lands. Mirror
				// the host's turn policy (local-runtime-host `shouldContinue`):
				// continue whenever the conversation already holds messages,
				// run only for a blank (package-strategy) worker.
				const seeded = subAgent.getMessages().length > 0;
				const result = seeded
					? await subAgent.continue(workerTask)
					: await subAgent.run(workerTask);
				runControl.markSettled();
				if (config.onSubAgentControlClosed) {
					try {
						config.onSubAgentControlClosed(subAgentId);
					} catch {
						// Best-effort observer callback.
					}
				}
				// The parent receives the result envelope: the subagent's
				// complete self-authored report plus resolvable references.
				// Nothing is clamped here; oversized single results are handled
				// by the cache-oversized result policy at the protocol layer,
				// and older summaries are consolidated by the regular kline
				// compaction once the context threshold is reached.
				const { envelope } = await buildSubAgentResultEnvelope({
					task: input.task,
					resultText: result.text,
					finishReason: result.finishReason,
					consolidator: config.consolidatorFactory?.({
						subAgentId,
						conversationId,
						parentAgentId,
						task: input.task,
					}),
				});
				const output: SpawnAgentOutput = {
					text: JSON.stringify(envelope),
					iterations: result.iterations,
					finishReason: result.finishReason,
					usage: {
						inputTokens: result.usage.inputTokens,
						outputTokens: result.usage.outputTokens,
					},
					envelope,
					contextPreparation,
					contextStrategy: strategyProvenance,
				};
				if (config.onSubAgentEnd) {
					try {
						await config.onSubAgentEnd({
							subAgentId,
							conversationId,
							parentAgentId,
							input,
							result: output,
							agentResult: result,
							role: "worker",
							contextPackageId: prepared?.packageId,
						});
					} catch {
						// Best-effort observer callback.
					}
				}
				return output;
			} catch (error) {
				runControl.markSettled();
				if (config.onSubAgentControlClosed) {
					try {
						config.onSubAgentControlClosed(subAgentId);
					} catch {
						// Best-effort observer callback.
					}
				}
				if (config.onSubAgentEnd) {
					// Snapshot prior messages defensively: a failed snapshot
					// must not swallow the end callback itself (M3.2 §4 —
					// preserve everything the agent produced before the
					// failure/abort; the child transcript is persisted from
					// agentResult.messages).
					let priorMessages: ReturnType<typeof subAgent.getMessages> = [];
					try {
						priorMessages = subAgent.getMessages();
					} catch {
						priorMessages = [];
					}
					try {
						await config.onSubAgentEnd({
							subAgentId,
							conversationId,
							parentAgentId,
							input,
							agentResult: {
								text: "",
								usage: { inputTokens: 0, outputTokens: 0 },
								messages: priorMessages,
								toolCalls: [],
								iterations: 0,
								finishReason: "aborted",
								model: {
									id: config.configProvider.getConnectionConfig().modelId,
									provider:
										config.configProvider.getConnectionConfig().providerId,
								},
								startedAt: new Date(),
								endedAt: new Date(),
								durationMs: 0,
							},
							role: "worker",
							...(prepared?.packageId
								? { contextPackageId: prepared.packageId }
								: {}),
							error: error instanceof Error ? error : new Error(String(error)),
						});
					} catch {
						// Best-effort observer callback.
					}
				}
				throw error;
			}
		},
		timeoutMs: 300000,
		retryable: false,
	});
}
