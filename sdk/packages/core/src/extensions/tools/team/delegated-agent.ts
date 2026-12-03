import type {
	AgentConfig,
	AgentEvent,
	AgentHooks,
	AgentTool,
	BasicLogger,
	HookErrorMode,
	ITelemetryService,
	ToolApprovalRequest,
	ToolApprovalResult,
} from "@cline/shared";
import { SessionRuntime } from "../../../runtime/orchestration/session-runtime-orchestrator";
import {
	buildSubAgentSystemPrompt,
	buildTeammateSystemPrompt,
} from "./subagent-prompts";

type AgentExtension = NonNullable<AgentConfig["extensions"]>[number];

export type DelegatedAgentConnectionConfig = Pick<
	AgentConfig,
	| "providerId"
	| "modelId"
	| "apiKey"
	| "baseUrl"
	| "headers"
	| "onAuthError"
	| "providerConfig"
	| "knownModels"
	| "thinking"
	| "reasoningEffort"
	| "thinkingBudgetTokens"
	| "maxTokensPerTurn"
	| "temperature"
>;

export interface DelegatedAgentRuntimeConfig
	extends DelegatedAgentConnectionConfig {
	cwd?: string;
	providerId: string;
	clinePlatform?: string;
	clineIdeName?: string;
	maxIterations?: number;
	hooks?: AgentHooks;
	extensions?: AgentExtension[];
	logger?: BasicLogger;
	telemetry?: ITelemetryService;
	workspaceMetadata?: string;
	/**
	 * Stable end-user identity inherited from the parent session so
	 * delegated-agent telemetry (Langfuse `userId`) groups with the user.
	 */
	distinctId?: string;
	/**
	 * Root core session id inherited from the parent session so
	 * delegated-agent telemetry (Langfuse `sessionId`) groups with it.
	 */
	sessionId?: string;
}

export interface DelegatedAgentConfigProvider {
	getRuntimeConfig(): DelegatedAgentRuntimeConfig;
	getConnectionConfig(): DelegatedAgentConnectionConfig;
	updateConnectionDefaults(
		overrides: Partial<DelegatedAgentConnectionConfig>,
	): void;
}

export type DelegatedAgentKind = "subagent" | "teammate";

export interface BuildDelegatedAgentConfigOptions {
	kind: DelegatedAgentKind;
	prompt: string;
	tools: AgentTool[];
	configProvider: DelegatedAgentConfigProvider;
	parentAgentId?: string;
	maxIterations?: number;
	abortSignal?: AbortSignal;
	onEvent?: (event: AgentEvent) => void;
	hookErrorMode?: HookErrorMode;
	toolPolicies?: AgentConfig["toolPolicies"];
	requestToolApproval?: (
		request: ToolApprovalRequest,
	) => Promise<ToolApprovalResult> | ToolApprovalResult;
	role?: string;
	cwd?: string;
	/**
	 * Read at every model-request boundary of the delegated run (never during
	 * a running tool call): returning a string injects it as a user message
	 * into the delegated agent's own context. Used for user→subagent
	 * messaging (M3.2); the queue lives with the spawn control, not here.
	 */
	consumePendingUserMessage?: () => string | undefined;
	/**
	 * Context-fork seed (M6): the parent agent's effective messages at
	 * delegation time, deep-cloned by the caller. Seeded into this agent's
	 * conversation store as a snapshot; the delegated task is appended as
	 * the first NEW message after the shared prefix. Absent for the
	 * package/self-retrieval strategies, which start from an empty
	 * conversation.
	 */
	initialMessages?: AgentConfig["initialMessages"];
	/**
	 * Use this system prompt verbatim instead of wrapping the spawn prompt
	 * in a subagent prompt (M6 context fork): the worker inherits the
	 * parent's composed prompt so parent and worker serialize the same
	 * prefix. Worker-scoped framing (result contract) then rides in the
	 * task text, after the shared prefix.
	 */
	systemPromptOverride?: string;
}

export function createDelegatedAgentConfigProvider(
	initialConfig: DelegatedAgentRuntimeConfig,
): DelegatedAgentConfigProvider {
	let runtimeConfig: DelegatedAgentRuntimeConfig = { ...initialConfig };

	return {
		getRuntimeConfig: () => runtimeConfig,
		getConnectionConfig: () => ({
			providerId: runtimeConfig.providerId,
			modelId: runtimeConfig.modelId,
			apiKey: runtimeConfig.apiKey,
			baseUrl: runtimeConfig.baseUrl,
			headers: runtimeConfig.headers,
			onAuthError: runtimeConfig.onAuthError,
			providerConfig: runtimeConfig.providerConfig,
			knownModels: runtimeConfig.knownModels,
			thinking: runtimeConfig.thinking,
			reasoningEffort: runtimeConfig.reasoningEffort,
			thinkingBudgetTokens: runtimeConfig.thinkingBudgetTokens,
			maxTokensPerTurn: runtimeConfig.maxTokensPerTurn,
			temperature: runtimeConfig.temperature,
		}),
		updateConnectionDefaults: (overrides) => {
			runtimeConfig = {
				...runtimeConfig,
				...overrides,
			};
		},
	};
}

export function buildDelegatedAgentConfig(
	options: BuildDelegatedAgentConfigOptions,
): AgentConfig & { role?: string } {
	const runtimeConfig = options.configProvider.getRuntimeConfig();
	// M6 context fork: a forked worker keeps the parent's composed system
	// prompt verbatim (prefix identity). Otherwise the spawn prompt is
	// wrapped in the subagent wrapper prompt as before (package strategy).
	const systemPrompt =
		options.systemPromptOverride !== undefined
			? options.systemPromptOverride
			: options.kind === "teammate"
				? buildTeammateSystemPrompt(options.prompt, runtimeConfig)
				: buildSubAgentSystemPrompt(options.prompt, runtimeConfig);

	return {
		...options.configProvider.getConnectionConfig(),
		distinctId: runtimeConfig.distinctId,
		sessionId: runtimeConfig.sessionId,
		systemPrompt,
		tools: options.tools,
		maxIterations: options.maxIterations ?? runtimeConfig.maxIterations,
		parentAgentId: options.parentAgentId,
		abortSignal: options.abortSignal,
		onEvent: options.onEvent,
		hooks: runtimeConfig.hooks,
		extensions: runtimeConfig.extensions,
		hookErrorMode: options.hookErrorMode,
		toolPolicies: options.toolPolicies,
		requestToolApproval: options.requestToolApproval,
		logger: runtimeConfig.logger,
		role: options.role,
		consumePendingUserMessage: options.consumePendingUserMessage,
		...(options.initialMessages
			? { initialMessages: options.initialMessages }
			: {}),
	};
}

export function createDelegatedAgent(
	options: BuildDelegatedAgentConfigOptions,
): SessionRuntime {
	const config = buildDelegatedAgentConfig(options);
	const session = new SessionRuntime(config);
	if (config.onEvent) {
		session.subscribeEvents(config.onEvent);
	}
	return session;
}

/**
 * Live handle for one running subagent (M3.2). Registered by the spawn tool
 * with the host so user messages and cancellation can be routed to the exact
 * agent — never to the parent. All methods are safe to call at any time:
 * message delivery waits for the agent's next model-request boundary (a
 * running tool call is never interrupted), and `abort` only cancels this
 * agent's run. Persisted artifacts survive an abort.
 */
export interface SubAgentControl {
	subAgentId: string;
	conversationId: string;
	parentAgentId: string;
	role: "context" | "worker";
	/** Task the agent was delegated (its initial prompt). */
	task: string;
	/** True while the delegated run has not finished. */
	isRunning(): boolean;
	/**
	 * Queue a user message for this agent's own context. Returns false when
	 * the agent already finished (the message is then dropped, not rerouted).
	 */
	sendMessage(text: string): boolean;
	/** Abort this agent's run only; persisted artifacts are preserved. */
	abort(reason?: unknown): void;
	/** Snapshot of the agent's current conversation (its own context). */
	getMessages(): import("@cline/shared").AgentResult["messages"];
}

export interface DelegatedAgentRunControl {
	control: SubAgentControl;
	/** Mark the delegated run as finished (control stops accepting input). */
	markSettled(): void;
}

/**
 * Shared user-message queue for one delegated agent (M3.2). The queue is
 * created BEFORE the agent so its `drain` can be wired into the agent config
 * (`consumePendingUserMessage`, consumed at every model-request boundary),
 * while the SubAgentControl writes into the same queue via `push`.
 */
export interface SubAgentMessageQueue {
	/** Drain the next queued user message, oldest first. */
	drain: () => string | undefined;
	/** Enqueue a user message for the agent's own context. */
	push: (text: string) => void;
	/** Queued (not yet drained) message count. */
	size: () => number;
}

export function createSubAgentMessageQueue(): SubAgentMessageQueue {
	const queue: string[] = [];
	return {
		drain: () => queue.shift(),
		push: (text: string) => {
			queue.push(text);
		},
		size: () => queue.length,
	};
}

/**
 * Build the shared SubAgentControl for a delegated agent run: a message
 * queue consumed by the agent's `consumePendingUserMessage` config and an
 * isolated abort controller linked to (but not shared with) the parent
 * signal. Used by the spawn tool for workers and by the context-preparation
 * step for the context agent.
 */
export function createDelegatedAgentRunControl(options: {
	agent: Pick<SessionRuntime, "notifyPendingUserMessage" | "getMessages">;
	/** Queue shared with the agent config's `consumePendingUserMessage`. */
	messageQueue: SubAgentMessageQueue;
	subAgentId: string;
	conversationId: string;
	parentAgentId: string;
	role: "context" | "worker";
	task: string;
	abortController: AbortController;
}): DelegatedAgentRunControl {
	let settled = false;
	return {
		markSettled: () => {
			settled = true;
		},
		control: {
			subAgentId: options.subAgentId,
			conversationId: options.conversationId,
			parentAgentId: options.parentAgentId,
			role: options.role,
			task: options.task,
			isRunning: () => !settled,
			sendMessage: (text: string) => {
				const trimmed = text.trim();
				if (!trimmed || settled) return false;
				options.messageQueue.push(trimmed);
				options.agent.notifyPendingUserMessage();
				return true;
			},
			abort: (reason?: unknown) => {
				if (!settled) {
					options.abortController.abort(reason ?? "subagent cancelled by user");
				}
			},
			getMessages: () => options.agent.getMessages(),
		},
	};
}
