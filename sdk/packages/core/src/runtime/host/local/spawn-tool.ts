import type { AgentEvent, AgentTool } from "@cline/shared";
import { renderContextPackageForWorker } from "../../../extensions/context/kline/context-package";
import { createKlineContextStore } from "../../../extensions/context/kline/kline-store";
import {
	createBuiltinTools,
	resolveToolPresetName,
	type ToolExecutors,
	ToolPresets,
} from "../../../extensions/tools";
import type {
	PreparedWorkerContext,
	SubAgentEndContext,
	SubAgentStartContext,
} from "../../../extensions/tools/team";
import { createSpawnAgentTool } from "../../../extensions/tools/team";
import { computeForkContext } from "../../../extensions/tools/team/context-fork";
import {
	buildApprovalConstraintsText,
	buildSelfRetrievalTask,
	runContextPreparation,
} from "../../../extensions/tools/team/context-preparation";
import type {
	DelegatedAgentConfigProvider,
	SubAgentControl,
} from "../../../extensions/tools/team/delegated-agent";
import { createKlineSubAgentConsolidator } from "../../../extensions/tools/team/subagent-result";
import { buildTelemetryAgentIdentity } from "../../../services/agent-events";
import { filterDisabledTools } from "../../../services/global-settings";
import {
	captureAgentCreated,
	captureSubagentExecution,
} from "../../../services/telemetry/core-events";
import type { CoreSessionConfig } from "../../../types/config";
import type { ActiveSession } from "../../../types/session";

export type SubAgentStartTracker = Map<
	string,
	{ startedAt: number; rootSessionId: string }
>;

export interface SpawnToolDeps {
	getSession(sessionId: string): ActiveSession | undefined;
	subAgentStarts: SubAgentStartTracker;
	onAgentEvent(
		rootSessionId: string,
		config: CoreSessionConfig,
		event: AgentEvent,
	): void;
	invokeBackendOptional(method: string, ...args: unknown[]): Promise<void>;
	/** Register a live subagent control for user routing (M3.2). */
	registerSubAgentControl(control: SubAgentControl, sessionId: string): void;
	/** Remove a subagent control after its run settled. */
	unregisterSubAgentControl(subAgentId: string): void;
}

export interface SessionSubAgentLifecycleCallbacks {
	onSubAgentEvent: (event: AgentEvent) => void;
	onSubAgentStart: (context: SubAgentStartContext) => void;
	onSubAgentEnd: (context: SubAgentEndContext) => void;
	/** Register the live control of a starting subagent (M3.2). */
	onSubAgentControl: (control: SubAgentControl) => void;
	/** Called when a registered subagent control's run has settled. */
	onSubAgentControlClosed: (subAgentId: string) => void;
}

export function createSessionSubAgentLifecycleCallbacks(
	deps: SpawnToolDeps,
	config: CoreSessionConfig,
	rootSessionId: string,
): SessionSubAgentLifecycleCallbacks {
	return {
		onSubAgentEvent: (event) => deps.onAgentEvent(rootSessionId, config, event),
		onSubAgentControl: (control) =>
			deps.registerSubAgentControl(control, rootSessionId),
		onSubAgentControlClosed: (subAgentId) =>
			deps.unregisterSubAgentControl(subAgentId),
		onSubAgentStart: (context) => {
			const teamRuntime = deps.getSession(rootSessionId)?.runtime.teamRuntime;
			deps.subAgentStarts.set(context.subAgentId, {
				startedAt: Date.now(),
				rootSessionId,
			});
			const agentIdentity = buildTelemetryAgentIdentity({
				agentId: context.subAgentId,
				conversationId: context.conversationId,
				parentAgentId: context.parentAgentId,
				teamId: teamRuntime?.getTeamId(),
				teamName: teamRuntime?.getTeamName(),
				createdByAgentId: context.parentAgentId,
			});
			if (agentIdentity) {
				captureAgentCreated(config.telemetry, {
					ulid: rootSessionId,
					modelId: config.modelId,
					provider: config.providerId,
					...agentIdentity,
				});
			}
			captureSubagentExecution(config.telemetry, {
				event: "started",
				ulid: rootSessionId,
				durationMs: 0,
				parentId: context.parentAgentId,
				agentId: context.subAgentId,
				...agentIdentity,
			});
			void deps.invokeBackendOptional(
				"handleSubAgentStart",
				rootSessionId,
				context,
			);
		},
		onSubAgentEnd: (context) => {
			const teamRuntime = deps.getSession(rootSessionId)?.runtime.teamRuntime;
			const started = deps.subAgentStarts.get(context.subAgentId);
			const durationMs = started ? Date.now() - started.startedAt : 0;
			const outputLines = context.result?.text
				? context.result.text.split("\n").length
				: 0;
			captureSubagentExecution(config.telemetry, {
				event: "ended",
				ulid: rootSessionId,
				durationMs,
				outputLines,
				errorMessage: context.error ? String(context.error) : undefined,
				agentId: context.subAgentId,
				parentId: context.parentAgentId,
				...buildTelemetryAgentIdentity({
					agentId: context.subAgentId,
					conversationId: context.conversationId,
					parentAgentId: context.parentAgentId,
					teamId: teamRuntime?.getTeamId(),
					teamName: teamRuntime?.getTeamName(),
					createdByAgentId: context.parentAgentId,
				}),
			});
			deps.subAgentStarts.delete(context.subAgentId);
			void deps.invokeBackendOptional(
				"handleSubAgentEnd",
				rootSessionId,
				context,
			);
		},
	};
}

export function createSessionSpawnTool(
	deps: SpawnToolDeps,
	config: CoreSessionConfig,
	rootSessionId: string,
	toolExecutors?: Partial<ToolExecutors>,
): AgentTool {
	const lifecycle = createSessionSubAgentLifecycleCallbacks(
		deps,
		config,
		rootSessionId,
	);
	const delegatedConfigProvider: DelegatedAgentConfigProvider = {
		getRuntimeConfig: () =>
			deps
				.getSession(rootSessionId)
				?.runtime.delegatedAgentConfigProvider?.getRuntimeConfig() ?? {
				providerId: config.providerId,
				modelId: config.modelId,
				cwd: config.cwd,
				apiKey: config.apiKey,
				baseUrl: config.baseUrl,
				headers: config.headers,
				providerConfig: config.providerConfig,
				knownModels: config.knownModels,
				thinking: config.thinking,
				maxIterations: config.maxIterations,
				hooks: config.hooks,
				extensions: config.extensions,
				logger: config.logger,
				telemetry: config.telemetry,
			},
		getConnectionConfig: () =>
			deps
				.getSession(rootSessionId)
				?.runtime.delegatedAgentConfigProvider?.getConnectionConfig() ?? {
				providerId: config.providerId,
				modelId: config.modelId,
				apiKey: config.apiKey,
				baseUrl: config.baseUrl,
				headers: config.headers,
				providerConfig: config.providerConfig,
				knownModels: config.knownModels,
				thinking: config.thinking,
			},
		updateConnectionDefaults: () => {},
	};
	const createSubAgentTools = () => {
		const tools: AgentTool[] = config.enableTools
			? createBuiltinTools({
					cwd: config.cwd,
					telemetry: config.telemetry,
					...ToolPresets[resolveToolPresetName({ mode: config.mode })],
					executors: toolExecutors,
				})
			: [];
		if (config.enableSpawnAgent) {
			tools.push(
				createSessionSpawnTool(deps, config, rootSessionId, toolExecutors),
			);
		}
		return filterDisabledTools(tools);
	};
	const klineEnabled =
		config.compaction?.enabled === true &&
		config.compaction?.strategy === "kline";
	return createSpawnAgentTool({
		configProvider: delegatedConfigProvider,
		createSubAgentTools,
		// M3: no result budget — the parent receives the subagent's complete
		// report; oversized single results are guarded by the tool's
		// cache-oversized result policy and the regular kline compaction.
		// With kline enabled the full result is additionally archived in the
		// session's kline store and consolidated into the thematic memory via
		// the validated applyExtraction path.
		consolidatorFactory: klineEnabled
			? ({ subAgentId, conversationId, parentAgentId }) =>
					createKlineSubAgentConsolidator({
						store: createKlineContextStore({
							sessionId: rootSessionId,
							...(config.compaction?.kline?.rootDir
								? { rootDir: config.compaction.kline.rootDir }
								: {}),
						}),
						sessionId: rootSessionId,
						parentAgentId,
						subAgentId,
						conversationId,
					})
			: undefined,
		// M6 context fork (§2): compute the parent's effective context —
		// live messages projected through the compaction sidecar — for the
		// fork strategy. Runs before any worker exists; a failure surfaces
		// as a controlled package fallback (§5 class 1), and nested spawns
		// (a worker delegating its own task) fall back because the calling
		// agent's context is not the root session's.
		prepareContextFork: async ({ context }) => {
			const session = deps.getSession(rootSessionId);
			const agent = session?.agent;
			if (!session || !agent) {
				return undefined;
			}
			if (context.agentId !== agent.getAgentId()) {
				return undefined;
			}
			const systemPrompt = await agent.getEffectiveSystemPrompt();
			if (!systemPrompt) {
				return undefined;
			}
			const sourceMessages = agent.getMessages();
			const outcome = computeForkContext({
				messages: sourceMessages,
				compactionState: session.compactionState,
			});
			if (!outcome.ok) {
				throw new Error(`${outcome.reason}: ${outcome.message}`);
			}
			return {
				seedMessages: outcome.seedMessages,
				systemPrompt,
				warnings: [
					// Diagnostic: distinguishes an empty parent store
					// (seeded 0/0) from a populated one that projection or
					// trimming cut down (seeded N/M).
					`fork: seeded ${outcome.seedMessages.length}/${sourceMessages.length} parent messages${
						outcome.projection === "applied"
							? " (compaction projection applied)"
							: " (no compaction projection)"
					}`,
				],
			};
		},
		// M3.1 (variant B): a dedicated context agent prepares a persisted
		// ContextPackage per delegated task. Variant C (worker self-retrieval)
		// is the explicit config/fallback path. Preparation runs once per
		// delegation — never per tool call.
		prepareContext: klineEnabled
			? ({ task, context }) =>
					runSessionContextPreparation({
						deps,
						config,
						rootSessionId,
						delegatedConfigProvider,
						toolExecutors,
						task,
						parentAgentId: context.agentId,
						abortSignal: context.signal,
						onEvent: lifecycle.onSubAgentEvent,
						lifecycle,
						mode: config.compaction?.kline?.contextPreparation ?? "package",
					})
			: undefined,
		...lifecycle,
	}) as AgentTool;
}

/** Context-preparation step for one delegation (kline sessions). */
async function runSessionContextPreparation(input: {
	deps: SpawnToolDeps;
	config: CoreSessionConfig;
	rootSessionId: string;
	delegatedConfigProvider: DelegatedAgentConfigProvider;
	toolExecutors?: Partial<ToolExecutors>;
	task: string;
	parentAgentId: string;
	abortSignal?: AbortSignal;
	onEvent: (event: AgentEvent) => void;
	lifecycle: Pick<
		SessionSubAgentLifecycleCallbacks,
		| "onSubAgentStart"
		| "onSubAgentEnd"
		| "onSubAgentControl"
		| "onSubAgentControlClosed"
	>;
	mode: "package" | "self-retrieval";
}): Promise<PreparedWorkerContext | undefined> {
	const { config, rootSessionId } = input;
	const store = createKlineContextStore({
		sessionId: rootSessionId,
		...(config.compaction?.kline?.rootDir
			? { rootDir: config.compaction.kline.rootDir }
			: {}),
	});
	if (input.mode === "self-retrieval") {
		return {
			workerTask: input.task,
			mode: "self-retrieval",
			warnings: [],
		};
	}
	// Read-only file tools for the context agent (project inspection). Reuse
	// the exact builtin executors — read_files resolves kline:// references.
	const fileTools = config.enableTools
		? createBuiltinTools({
				cwd: config.cwd,
				telemetry: config.telemetry,
				...ToolPresets[resolveToolPresetName({ mode: config.mode })],
				executors: input.toolExecutors,
			}).filter((tool) => ["read_files", "search_codebase"].includes(tool.name))
		: [];
	// Observability (M3.3): run the context agent through the same lifecycle
	// path as workers (telemetry + handleSubAgentStart/End persistence) so it
	// is visible in the existing subagent UI instead of an invisible step.
	const lifecycleInput = {
		systemPrompt:
			"Context preparation agent: assembles the context package for a delegated task.",
		task: input.task,
	} as import("../../../extensions/tools/team/spawn-agent-tool").SpawnAgentInput;
	let contextSubAgentId: string | undefined;
	let contextConversationId: string | undefined;
	const outcome = await runContextPreparation({
		task: input.task,
		parentTaskId: rootSessionId,
		parentAgentId: input.parentAgentId,
		store,
		configProvider: input.delegatedConfigProvider,
		getParentMessages: () =>
			input.deps.getSession(rootSessionId)?.agent.getMessages() ?? [],
		fileTools,
		maxIterations: config.maxIterations,
		abortSignal: input.abortSignal,
		onEvent: input.onEvent,
		approvalConstraints: buildApprovalConstraintsText(),
		mode: input.mode,
		onSubAgentControl: input.lifecycle.onSubAgentControl,
		onSubAgentControlClosed: input.lifecycle.onSubAgentControlClosed,
		onAgentStarted: (ids) => {
			contextSubAgentId = ids.subAgentId;
			contextConversationId = ids.conversationId;
			try {
				input.lifecycle.onSubAgentStart({
					subAgentId: ids.subAgentId,
					conversationId: ids.conversationId,
					parentAgentId: input.parentAgentId,
					input: lifecycleInput,
					role: "context",
				});
			} catch {
				// Observability must never break preparation.
			}
		},
	});
	// Mirror the worker lifecycle for the context agent (end event).
	if (contextSubAgentId && contextConversationId) {
		try {
			input.lifecycle.onSubAgentEnd({
				subAgentId: contextSubAgentId,
				conversationId: contextConversationId,
				parentAgentId: input.parentAgentId,
				input: lifecycleInput,
				role: "context",
				...(outcome.status === "failed"
					? { error: new Error(outcome.error ?? "context preparation failed") }
					: {}),
				result: {
					text:
						outcome.status === "completed"
							? `context package ${outcome.package?.taskId ?? ""} prepared`
							: `context preparation failed: ${outcome.error ?? "unknown"}`,
					iterations: outcome.agentResult?.iterations ?? 0,
					finishReason: outcome.status === "completed" ? "completed" : "error",
					usage: {
						inputTokens: outcome.usage?.inputTokens ?? 0,
						outputTokens: outcome.usage?.outputTokens ?? 0,
					},
					contextPreparation: {
						status: outcome.status,
						mode: outcome.mode,
						packageId: outcome.package?.taskId,
						warnings: outcome.warnings,
					},
				},
				// Persist the context agent's own transcript like a worker's (M3.2):
				// without this the inspector finds no persisted transcript.
				...(outcome.agentResult ? { agentResult: outcome.agentResult } : {}),
			});
		} catch {
			// Observability must never break preparation.
		}
	}
	if (outcome.status === "completed" && outcome.package) {
		return {
			workerTask: renderContextPackageForWorker(outcome.package),
			packageId: outcome.package.taskId,
			mode: "package",
			warnings: outcome.warnings,
			...(contextSubAgentId ? { contextSubAgentId } : {}),
		};
	}
	if (outcome.status === "failed") {
		// Controlled fallback to variant C, clearly recorded (§4.6).
		return {
			workerTask: buildSelfRetrievalTask({
				task: input.task,
				fallbackReason: outcome.error ?? "unknown error",
			}),
			mode: "self-retrieval",
			warnings: outcome.warnings,
			...(contextSubAgentId ? { contextSubAgentId } : {}),
		};
	}
	return undefined;
}
