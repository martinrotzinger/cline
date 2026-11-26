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
	type ToolApprovalRequest,
	type ToolApprovalResult,
	type ToolPolicy,
	zodToJsonSchema,
} from "@cline/shared";
import { z } from "zod";
import {
	createDelegatedAgent,
	type DelegatedAgentConfigProvider,
} from "./delegated-agent";
import type { ContextPreparationMode } from "./context-preparation";
import {
	buildSubAgentResultEnvelope,
	type BuildSubAgentResultEnvelopeInput,
	type SubAgentResultEnvelope,
} from "./subagent-result";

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
	}) => Promise<PreparedWorkerContext | undefined> | PreparedWorkerContext | undefined;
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
			// Context preparation (variant B) runs before the worker is created:
			// one step per delegated task, never per tool call.
			let prepared: PreparedWorkerContext | undefined;
			let contextPreparation: SpawnAgentOutput["contextPreparation"];
			if (config.prepareContext) {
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

			const subAgent = createDelegatedAgent({
				kind: "subagent",
				prompt: input.systemPrompt,
				configProvider: config.configProvider,
				tools,
				maxIterations: config.defaultMaxIterations,
				parentAgentId: context.agentId,
				abortSignal: context.signal,
				onEvent: config.onSubAgentEvent,
				hookErrorMode: config.hookErrorMode,
				toolPolicies: config.toolPolicies,
				requestToolApproval: config.requestToolApproval,
			});
			const subAgentId = subAgent.getAgentId();
			const conversationId = subAgent.getConversationId();
			const parentAgentId = context.agentId;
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
				const result = await subAgent.run(prepared?.workerTask ?? input.task);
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
				if (config.onSubAgentEnd) {
					try {
						await config.onSubAgentEnd({
							subAgentId,
							conversationId,
							parentAgentId,
							input,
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
