import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AgentEvent,
	type AgentHooks,
	type CheckpointEntry,
	type CoreSettingsListInput,
	type CoreSettingsMutationResult,
	type CoreSettingsSnapshot,
	type CoreSettingsToggleInput,
	createSessionCompactionState,
	isSessionNotFoundError,
	type PendingPromptMutationResult,
	type ProviderSettingsManager,
	projectSessionCompactionState,
	readSessionCheckpointHistory,
	type SessionCompactionState,
	SessionSource,
	type SubAgentInfo,
	type SubAgentsMemorySnapshot,
	type SubAgentsSpawnResult,
	type TeamEvent,
	type ToolApprovalRequest,
	type ToolApprovalResult,
	type UserInstructionConfigService,
} from "@cline/core";
import {
	estimateRequestInputTokens,
	type MessageWithMetadata,
} from "@cline/shared";
import { resolveSessionDataDir } from "@cline/shared/storage";
import { createCliCore } from "../../session/session";
import { submitAndExitInTerminal } from "../../utils/approval";
import type {
	ChatCommandState,
	ForkSessionResult,
} from "../../utils/chat-commands";
import { createRuntimeHooks } from "../../utils/hooks";
import { setActiveCliSession } from "../../utils/output";
import { formatPluginIssueWarnings } from "../../utils/plugin-issues";
import { loadInteractiveResumeMessages } from "../../utils/resume";
import type { Config } from "../../utils/types";
import { markAbortInProgress } from "../active-runtime";
import type {
	PendingPromptSnapshot,
	PendingPromptSubmittedEvent,
} from "../session-events";
import {
	subscribeToAgentEvents,
	subscribeToPendingPromptEvents,
} from "../session-events";
import { createActiveContextCapture } from "../subagents/active-context-capture";
import {
	createSubAgentRegistry,
	type SubAgentLiveInfo,
	type SubAgentRegistry,
	type SubAgentSnapshot,
} from "../subagents/subagent-registry";
import { buildRestoredSubAgentSnapshots } from "../subagents/subagent-restore";
import { compactInteractiveMessages } from "./compaction";
import {
	createInteractiveExitSummary,
	type InteractiveExitSummary,
} from "./exit-summary";
import { buildForkSessionMetadata } from "./fork/metadata";
import { applyInteractiveModeConfig } from "./mode";
import { buildInteractiveSessionConfig } from "./session-config";

type CliCore = Awaited<ReturnType<typeof createCliCore>>;
type RuntimeHooks = ReturnType<typeof createRuntimeHooks>;
type StartedSession = Awaited<ReturnType<CliCore["start"]>>;
type CurrentTurnInput = Omit<Parameters<CliCore["send"]>[0], "sessionId">;
type CurrentTurnResult = Awaited<ReturnType<CliCore["send"]>>;
/**
 * The persisted-messages reader is tolerant: an unparseable file yields []
 * with no error. On resume that would present a CORRUPT record as a silently
 * empty session. Called when the reader returned nothing while the record's
 * messages file exists with content — rethrows a descriptive error so the TUI
 * surfaces the failure (Kline M3.3 / X.3: corrupted data must be recognized).
 */
async function assertPersistedMessagesReadable(
	manager: {
		get: (
			sessionId: string,
		) => Promise<{ messagesPath?: string | null } | undefined | null>;
	},
	sessionId: string,
): Promise<void> {
	const row = await Promise.resolve(manager.get(sessionId)).catch(
		() => undefined,
	);
	let messagesPath = row?.messagesPath?.trim() || undefined;
	if (!messagesPath) {
		// Active-session records created by a non-readOnly resume (initial
		// messages empty → no resumedArtifacts) do not carry artifacts, so
		// fall back to the conventional session-dir layout.
		const candidate = join(
			resolveSessionDataDir(),
			sessionId,
			`${sessionId}.messages.json`,
		);
		if (existsSync(candidate)) {
			messagesPath = candidate;
		}
	}
	if (!messagesPath || !existsSync(messagesPath)) return;
	const raw = readFileSync(messagesPath, "utf8").trim();
	if (!raw) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(
			`Failed to load session ${sessionId}: persisted messages file is corrupt and unreadable (${messagesPath})`,
		);
	}
	const messages = Array.isArray(parsed)
		? parsed
		: (parsed as { messages?: unknown } | null)?.messages;
	if (!Array.isArray(messages)) {
		throw new Error(
			`Failed to load session ${sessionId}: persisted messages file has an invalid structure (${messagesPath})`,
		);
	}
	if (messages.length > 0) {
		throw new Error(
			`Failed to load session ${sessionId}: persisted messages could not be read from ${messagesPath}`,
		);
	}
}

export type SessionConnectionUpdate = Parameters<
	CliCore["updateSessionConnection"]
>[1];
type AskQuestionRef = {
	current: ((question: string, options: string[]) => Promise<string>) | null;
};
type CurrentMessagesRead =
	| { messages: MessageWithMetadata[]; status: "read" }
	| { messages: MessageWithMetadata[]; status: "recovered" }
	| { messages: MessageWithMetadata[]; status: "stale" };
type MissingSessionRecovery = {
	messages: MessageWithMetadata[];
};
type ToolPolicyResolver = (
	toolName: string,
) => NonNullable<Config["toolPolicies"]>[string];

function withInteractiveApprovalPolicyHook(
	hooks: AgentHooks | undefined,
	resolveToolPolicy: ToolPolicyResolver,
): AgentHooks {
	return {
		...hooks,
		beforeTool: async (ctx) => {
			const result = await hooks?.beforeTool?.(ctx);
			if (result?.stop || result?.skip) {
				return result;
			}
			const policy = resolveToolPolicy(ctx.toolCall.toolName);
			return {
				...result,
				policy: {
					...result?.policy,
					autoApprove: policy.autoApprove,
				},
			};
		},
	};
}

export function createInteractiveSessionRuntime(input: {
	config: Config;
	providerSettingsManager: ProviderSettingsManager;
	userInstructionService?: UserInstructionConfigService;
	resumeSessionId?: string;
	chatCommandState: ChatCommandState;
	requestToolApproval: (
		request: ToolApprovalRequest,
	) => Promise<ToolApprovalResult>;
	resolveToolPolicy: ToolPolicyResolver;
	askQuestionRef: AskQuestionRef;
	resolveMistakeLimitDecision: Config["onConsecutiveMistakeLimitReached"];
	switchToActModeTool: NonNullable<Config["extraTools"]>[number];
	onAgentEvent: (event: AgentEvent) => void;
	onTeamEvent: (event: TeamEvent) => void;
	onPendingPrompts: (event: PendingPromptSnapshot) => void;
	onPendingPromptSubmitted: (event: PendingPromptSubmittedEvent) => void;
	onActiveSessionChange?: () => void;
}) {
	let sessionManager: CliCore | undefined;
	let sessionManagerPromise: Promise<CliCore> | undefined;
	let runtimeHooks: RuntimeHooks | undefined;
	let unsubscribeAgent = () => {};
	let unsubscribePendingPrompts = () => {};
	let startupPromise: Promise<void> | undefined;
	let startupError: unknown;
	let shutdownRequested = false;
	let activeSessionId = "";
	let abortRequested = false;
	let missingSessionRecoveryPromise:
		| Promise<MissingSessionRecovery>
		| undefined;
	// A reset can happen while an earlier manager.start() is still in flight.
	// Bump this before resets and restarts so stale starts cannot become active.
	let sessionStartGeneration = 0;
	let manualCompactionAbortController: AbortController | undefined;

	// --- Subagent observability & control ---------------------------------
	// Registry folds the live AgentEvent stream (events stamped with
	// parentAgentId) into per-subagent snapshots; the capture hook records the
	// exact model context (Active Context) per agent via the beforeModel hook.
	const subAgentRegistry: SubAgentRegistry = createSubAgentRegistry();
	const activeContext = createActiveContextCapture();
	const subAgentListeners = new Set<() => void>();
	let notifySubAgentsScheduled = false;
	const notifySubAgentListeners = (): void => {
		if (notifySubAgentsScheduled) return;
		notifySubAgentsScheduled = true;
		// Coalesce bursts of streaming events into one UI refresh per tick.
		queueMicrotask(() => {
			notifySubAgentsScheduled = false;
			for (const listener of subAgentListeners) {
				try {
					listener();
				} catch {
					// Listener errors must never break the event pipeline.
				}
			}
		});
	};

	const clearSubAgentState = (): void => {
		subAgentRegistry.clear();
		activeContext.clear();
		teammateAgentIdByRuntimeId.clear();
		notifySubAgentListeners();
	};

	/**
	 * Team teammates run under generated runtime agent ids (`agent_<uuid>`),
	 * while team events and direct-message routing use the team agent id
	 * (e.g. "punster-pete"). Keep the mapping from `teammate_spawned` so
	 * teammate agent events fold into the snapshot the UI and the subagents
	 * service address by team id.
	 */
	const teammateAgentIdByRuntimeId = new Map<string, string>();

	const getSubAgentService = () => {
		const manager = sessionManager;
		const sessionId = activeSessionId;
		if (!manager || !sessionId) {
			throw new Error("No active session.");
		}
		// Both hosts provide `subAgents` (M7.1): the local runtime host runs
		// the session's own registry, the hub host forwards to the daemon.
		// If a session went away mid-call, callers degrade gracefully.
		return {
			sessionId,
			service: manager.subAgents,
		};
	};

	let pendingResumeSessionId = input.resumeSessionId?.trim() || undefined;

	const clearActiveSession = (): void => {
		activeSessionId = "";
		setActiveCliSession(undefined);
		input.onActiveSessionChange?.();
	};

	const applyStartedSession = (started: StartedSession): void => {
		setActiveCliSession({
			manifest: started.manifest,
		});
		activeSessionId = started.sessionId;
		// Subagent transcripts / Active Context snapshots are per-session
		// observations; a new (or restarted) session starts with a clean slate.
		clearSubAgentState();
		input.onActiveSessionChange?.();
		for (const message of formatPluginIssueWarnings(started.pluginIssues)) {
			input.onAgentEvent({
				type: "notice",
				noticeType: "status",
				displayRole: "status",
				message,
			});
		}
	};

	const createSessionManager = async (): Promise<CliCore> => {
		const manager = await createCliCore({
			// Interactive startup must never wait for a detached hub daemon to boot.
			// `auto` uses an already-compatible hub when one is immediately available,
			// but falls back to the local runtime while the hub is prewarmed in the
			// background. Forcing `hub` here routes through `ensureCompatibleLocalHubUrl`,
			// which can poll for up to the hub startup timeout before the TUI is usable.
			// Yolo and sandbox modes must stay fully local and must not prewarm or reuse
			// the shared daemon hub.
			backendMode: "auto",
			forceLocalBackend:
				input.config.mode === "yolo" || input.config.sandbox === true,
			capabilities: {
				toolExecutors: {
					askQuestion: (question, options) => {
						if (input.askQuestionRef.current) {
							return input.askQuestionRef.current(question, options);
						}
						return Promise.resolve(options[0] ?? "");
					},
					submit: submitAndExitInTerminal,
				},
				requestToolApproval: input.requestToolApproval,
			},
			logger: input.config.logger,
			cwd: input.config.cwd,
			workspaceRoot: input.config.workspaceRoot,
			toolPolicies: input.config.toolPolicies,
		});
		if (shutdownRequested) {
			await manager.dispose("cli_interactive_startup_cancelled");
			throw new Error("interactive runtime shutdown requested");
		}
		sessionManager = manager;
		runtimeHooks = createRuntimeHooks({
			verbose: input.config.verbose,
			yolo: input.config.mode === "yolo",
			cwd: input.config.cwd,
			workspaceRoot: input.config.workspaceRoot,
			dispatchHookEvent: async (payload) => {
				await manager.ingestHookEvent(payload);
			},
		});
		unsubscribeAgent = subscribeToAgentEvents(
			manager,
			(event) => {
				// Feed the subagent registry BEFORE the UI sees the event so snapshots
				// are fresh when listeners run.
				subAgentRegistry.handleAgentEvent(event);
				if (event.type !== "notice") {
					notifySubAgentListeners();
				}
				input.onAgentEvent(event);
			},
			{
				// Teammates are top-level delegated agents (teamRole "teammate");
				// their events never reach the main stream, so observe them here.
				// Their events carry the generated runtime agent id — rewrite it
				// to the team agent id so snapshots match the observable surface.
				onTeammateEvent: (event) => {
					const runtimeId = (event as { agentId?: string }).agentId;
					const teamAgentId = runtimeId
						? teammateAgentIdByRuntimeId.get(runtimeId)
						: undefined;
					subAgentRegistry.handleTeammateEvent(
						teamAgentId && teamAgentId !== runtimeId
							? ({ ...event, agentId: teamAgentId } as typeof event)
							: event,
					);
					notifySubAgentListeners();
				},
			},
		);
		unsubscribePendingPrompts = subscribeToPendingPromptEvents(manager, {
			onPendingPrompts: input.onPendingPrompts,
			onPendingPromptSubmitted: input.onPendingPromptSubmitted,
		});
		return manager;
	};

	const ensureSessionManager = (): Promise<CliCore> => {
		if (sessionManager) return Promise.resolve(sessionManager);
		if (shutdownRequested)
			return Promise.reject(
				new Error("interactive runtime shutdown requested"),
			);
		if (!sessionManagerPromise) {
			sessionManagerPromise = createSessionManager().finally(() => {
				sessionManagerPromise = undefined;
			});
		}
		return sessionManagerPromise;
	};

	const buildSessionConfig = (): Config => {
		if (!runtimeHooks) {
			throw new Error("interactive runtime hooks are unavailable");
		}
		// The Active Context capture must be installed for yolo mode too (no
		// runtime hooks there), so it is merged unconditionally. The approval
		// policy hook keeps ownership of beforeTool.
		const hooks = withInteractiveApprovalPolicyHook(
			{
				...runtimeHooks.hooks,
				beforeModel: (ctx) => {
					const result = runtimeHooks?.hooks?.beforeModel?.(ctx);
					activeContext.hooks.beforeModel?.(ctx);
					return result;
				},
			},
			input.resolveToolPolicy,
		);
		return buildInteractiveSessionConfig({
			config: input.config,
			chatCommandState: input.chatCommandState,
			runtimeHooks: { hooks },
			onTeamEvent: (event) => {
				// Enrich teammate snapshots with the delegated task and role so the
				// subagents view can label them without guessing from transcripts.
				if (event.type === "task_start") {
					subAgentRegistry.applyLiveInfo([
						{ subAgentId: event.agentId, task: event.message },
					]);
					notifySubAgentListeners();
				} else if (event.type === "teammate_spawned") {
					const runtimeAgentId = event.teammate.runtimeAgentId;
					if (runtimeAgentId) {
						teammateAgentIdByRuntimeId.set(runtimeAgentId, event.agentId);
					}
					subAgentRegistry.ensureSnapshot(event.agentId, {
						role:
							event.role === "context" || event.role === "worker"
								? event.role
								: undefined,
					});
					notifySubAgentListeners();
				}
				input.onTeamEvent(event);
			},
			resolveMistakeLimitDecision: input.resolveMistakeLimitDecision,
		});
	};

	const startFreshSession = async (
		initial: MessageWithMetadata[] = [],
		sessionMetadata?: Record<string, unknown>,
		initialCompactionState?: SessionCompactionState,
		// Restarting an old session associate with this ID,
		// For continuing the same conversation, e.g. after a config change.
		sessionId?: string,
	): Promise<void> => {
		const generation = sessionStartGeneration;
		const manager = await ensureSessionManager();
		const started = await manager.start({
			source: SessionSource.CLI,
			config: {
				...buildSessionConfig(),
				...(sessionId ? { sessionId } : {}),
			},
			toolPolicies: input.config.toolPolicies,
			interactive: true,
			initialMessages: initial,
			...(initialCompactionState ? { initialCompactionState } : {}),
			...(sessionMetadata ? { sessionMetadata } : {}),
			localRuntime: {
				onTeamRestored: () => {},
			},
		});
		if (generation !== sessionStartGeneration) {
			await manager.stop(started.sessionId).catch(() => {});
			return;
		}
		applyStartedSession(started);
	};

	const startResumedSession = async (
		resumeId: string,
		initial: MessageWithMetadata[] | undefined,
	): Promise<void> => {
		const generation = sessionStartGeneration;
		const manager = await ensureSessionManager();
		const started = await manager.start({
			source: SessionSource.CLI,
			config: {
				...buildSessionConfig(),
				sessionId: resumeId,
			},
			toolPolicies: input.config.toolPolicies,
			interactive: true,
			initialMessages: initial,
			localRuntime: {
				onTeamRestored: () => {},
			},
		});
		if (generation !== sessionStartGeneration) {
			await manager.stop(started.sessionId).catch(() => {});
			return;
		}
		applyStartedSession(started);
		// Historical subagents (M3.3): rebuild read-only snapshots from the
		// persisted child-session rows so the subagents view shows agents from
		// before the previous process exited. Best-effort.
		await restoreSubAgentsFromDisk(started.sessionId);
	};

	const ensureReady = async (): Promise<void> => {
		if (activeSessionId) {
			return;
		}
		if (startupPromise) {
			return await startupPromise;
		}
		startupPromise = (async () => {
			const manager = await ensureSessionManager();
			const resumeSessionId = pendingResumeSessionId;
			const initialMessages = await loadInteractiveResumeMessages(
				manager,
				resumeSessionId,
			);
			if (shutdownRequested) {
				return;
			}
			if (resumeSessionId) {
				await startResumedSession(resumeSessionId, initialMessages);
				if (pendingResumeSessionId === resumeSessionId) {
					pendingResumeSessionId = undefined;
				}
			} else {
				await startFreshSession(initialMessages);
			}
		})().catch((error) => {
			startupError = error;
			throw error;
		});
		return await startupPromise;
	};

	const listCoreSettings = async (
		settingsInput: CoreSettingsListInput,
	): Promise<CoreSettingsSnapshot> => {
		const manager = await ensureSessionManager();
		return await manager.settings.list(settingsInput);
	};
	const toggleCoreSettings = async (
		settingsInput: CoreSettingsToggleInput,
	): Promise<CoreSettingsMutationResult> => {
		const manager = await ensureSessionManager();
		return await manager.settings.toggle(settingsInput);
	};

	const readCurrentMessages = async (): Promise<CurrentMessagesRead> => {
		const manager = sessionManager;
		const sessionId = activeSessionId;
		if (!manager || !sessionId) {
			return { messages: [], status: "read" };
		}
		try {
			const messages = (await manager.readMessages(sessionId)) ?? [];
			if (messages.length === 0) {
				// M3.3/X.3: the persisted-messages reader is tolerant and
				// returns [] for an unparseable file — without this check a
				// corrupt record would resume as a silently EMPTY session.
				// Recognize the corruption explicitly so the TUI can surface it.
				await assertPersistedMessagesReadable(manager, sessionId);
			}
			return {
				messages,
				status: activeSessionId === sessionId ? "read" : "stale",
			};
		} catch (error) {
			if (
				abortRequested ||
				shutdownRequested ||
				!isSessionNotFoundError(error)
			) {
				throw error;
			}
			const recovery = await recoverMissingActiveSession(error);
			return { messages: recovery.messages, status: "recovered" };
		}
	};

	const readCompactionState = async (
		sessionId: string,
	): Promise<SessionCompactionState | undefined> => {
		const manager = sessionManager;
		if (!manager) {
			return undefined;
		}
		try {
			return await manager.readSessionCompactionState(sessionId);
		} catch (error) {
			input.config.logger?.log?.("Failed to read session compaction state", {
				sessionId,
				error,
				severity: "warn",
			});
			return undefined;
		}
	};

	const recoverMissingActiveSession = async (
		error: unknown,
	): Promise<MissingSessionRecovery> => {
		if (missingSessionRecoveryPromise) {
			return await missingSessionRecoveryPromise;
		}
		missingSessionRecoveryPromise = (async () => {
			const manager = sessionManager;
			const missingSessionId = activeSessionId;
			if (!manager || !missingSessionId || shutdownRequested) {
				return { messages: [] };
			}
			const messages = await manager
				.readMessages(missingSessionId)
				.catch(() => []);
			input.config.logger?.log("Recovering missing interactive session", {
				sessionId: missingSessionId,
				messageCount: messages.length,
				error,
				severity: "warn",
			});
			sessionStartGeneration += 1;
			pendingResumeSessionId = undefined;
			startupPromise = undefined;
			startupError = undefined;
			clearActiveSession();
			await startFreshSession(messages);
			return { messages };
		})().finally(() => {
			missingSessionRecoveryPromise = undefined;
		});
		return await missingSessionRecoveryPromise;
	};

	const readCurrentCompactionState = async (): Promise<
		SessionCompactionState | undefined
	> => {
		if (!activeSessionId) {
			return undefined;
		}
		return await readCompactionState(activeSessionId);
	};

	const stopCurrentSession = async (): Promise<void> => {
		const sessionId = activeSessionId;
		if (sessionManager && sessionId) {
			await sessionManager.stop(sessionId);
		}
	};

	const getExitSummary = async (): Promise<
		InteractiveExitSummary | undefined
	> => {
		const manager = sessionManager;
		const sessionId = activeSessionId.trim();
		if (!manager || !sessionId) {
			return undefined;
		}
		const readUsage = async () => {
			const usageSummary = await manager
				.getAccumulatedUsage(sessionId)
				.catch(() => undefined);
			return usageSummary?.aggregateUsage ?? usageSummary?.usage;
		};
		const [row, messages, usage] = await Promise.all([
			manager.get(sessionId).catch(() => undefined),
			manager.readMessages(sessionId).catch(() => []),
			readUsage(),
		]);
		return createInteractiveExitSummary({
			sessionId,
			row,
			messages,
			usage,
		});
	};

	const restartWithMessages = async (
		messages: MessageWithMetadata[],
		sessionMetadata?: Record<string, unknown>,
		initialCompactionState?: SessionCompactionState,
		options?: { preserveSessionId?: boolean },
	): Promise<void> => {
		// Config-only restarts (model/mode/account changes) continue the same
		// conversation, so they must keep the session id — otherwise each
		// restart mints a new session history entry for the same conversation.
		const reuseSessionId = options?.preserveSessionId
			? activeSessionId || undefined
			: undefined;
		sessionStartGeneration += 1;
		pendingResumeSessionId = undefined;
		startupError = undefined;
		// Publish the restart as the in-flight startup. Teardown leaves a window
		// with no active session, and without this barrier a concurrent
		// ensureReady() (e.g. a message submitted right after a plan/act toggle)
		// reads that window as "no session" and boots an empty session that then
		// races the restarted one for the active slot.
		const restart = (async () => {
			await stopCurrentSession();
			clearActiveSession();
			await startFreshSession(
				messages,
				sessionMetadata,
				initialCompactionState,
				reuseSessionId,
			);
		})().catch((error) => {
			startupError = error;
			throw error;
		});
		startupPromise = restart;
		try {
			await restart;
		} finally {
			// Restore the pre-restart steady state (startupPromise unset) so a
			// failed restart stays retryable by the next ensureReady(). A newer
			// startup that already replaced the barrier is left alone.
			if (startupPromise === restart) {
				startupPromise = undefined;
			}
		}
	};

	const restartWithCurrentMessages = async (): Promise<void> => {
		const [{ messages, status }, compactionState] = await Promise.all([
			readCurrentMessages(),
			readCurrentCompactionState(),
		]);
		if (status !== "read") {
			// If reading recovered a missing hub session, the current messages are
			// already in the replacement session. If the read is stale, another async
			// operation changed the active session while this read was in flight.
			return;
		}
		const projectedMessages = compactionState
			? projectSessionCompactionState(compactionState, messages)
			: undefined;
		await restartWithMessages(
			messages,
			undefined,
			projectedMessages
				? createSessionCompactionState({
						sourceMessages: messages,
						compactedMessages: projectedMessages,
						systemPrompt: compactionState?.system_prompt,
					})
				: undefined,
			{ preserveSessionId: true },
		);
	};

	const updateCurrentSessionConnection = async (
		update: SessionConnectionUpdate,
	): Promise<void> => {
		await ensureReady();
		const manager = sessionManager;
		const sessionId = activeSessionId;
		if (!manager || !sessionId) {
			// No live session to update; the next startup builds its config from
			// the already-mutated CLI config, so nothing else is needed.
			return;
		}
		await manager.updateSessionConnection(sessionId, update);
	};

	const restartEmpty = async (): Promise<void> => {
		await restartWithMessages([]);
	};

	const resetForNewSession = async (): Promise<void> => {
		sessionStartGeneration += 1;
		pendingResumeSessionId = undefined;
		startupPromise = undefined;
		startupError = undefined;
		const manager = sessionManager;
		const sessionId = activeSessionId;
		clearActiveSession();
		if (manager && sessionId) {
			await manager.stop(sessionId);
		}
	};

	const applyMode = async (mode: "plan" | "act"): Promise<void> => {
		await applyInteractiveModeConfig({
			config: input.config,
			mode,
			switchToActModeTool: input.switchToActModeTool,
		});
		await restartWithCurrentMessages();
	};

	const sendCurrentTurn = async (
		turnInput: CurrentTurnInput,
	): Promise<CurrentTurnResult> => {
		if (!sessionManager) {
			throw startupError instanceof Error
				? startupError
				: new Error("interactive session manager is unavailable");
		}
		const manager = sessionManager;
		try {
			return await manager.send({
				sessionId: activeSessionId,
				...turnInput,
			});
		} catch (error) {
			if (
				abortRequested ||
				shutdownRequested ||
				!isSessionNotFoundError(error)
			) {
				throw error;
			}
			await recoverMissingActiveSession(error);
			if (!activeSessionId || abortRequested || shutdownRequested) {
				throw error;
			}
			return await manager.send({
				sessionId: activeSessionId,
				...turnInput,
			});
		}
	};

	const updatePendingPrompt = async (input: {
		promptId: string;
		prompt?: string;
		delivery?: "queue" | "steer";
	}): Promise<PendingPromptMutationResult> => {
		if (!sessionManager) {
			throw startupError instanceof Error
				? startupError
				: new Error("interactive session manager is unavailable");
		}
		const result = await sessionManager.pendingPrompts.update({
			sessionId: activeSessionId,
			...input,
		});
		return {
			sessionId: result.sessionId,
			prompts: result.prompts,
			prompt: result.prompt,
			updated: result.updated,
			removed: result.removed,
		};
	};

	const getAccumulatedUsage = async (
		fallback: NonNullable<CurrentTurnResult>["usage"],
	) => {
		if (!sessionManager) {
			return fallback;
		}
		const usageSummary =
			await sessionManager.getAccumulatedUsage(activeSessionId);
		return usageSummary?.aggregateUsage ?? usageSummary?.usage ?? fallback;
	};

	const forkCurrentSession = async (): Promise<
		ForkSessionResult | undefined
	> => {
		const manager = sessionManager;
		if (!manager || !activeSessionId) {
			return undefined;
		}
		const forkedFromSessionId = activeSessionId;
		const sessionRecord = await manager.get(forkedFromSessionId);
		const messages = await manager
			.readMessages(forkedFromSessionId)
			.catch(() => undefined);
		if (!messages) {
			return undefined;
		}
		if (messages.length === 0) {
			throw new Error("Cannot fork an empty session.");
		}
		const compactionState = await readCompactionState(forkedFromSessionId);
		const projectedMessages = compactionState
			? projectSessionCompactionState(compactionState, messages)
			: undefined;
		await manager.stop(forkedFromSessionId);
		const forkMetadata = buildForkSessionMetadata({
			forkedFromSessionId,
			forkedAt: new Date().toISOString(),
			sourceSession: sessionRecord,
			messages,
		});
		await startFreshSession(
			messages,
			forkMetadata,
			projectedMessages
				? createSessionCompactionState({
						sourceMessages: messages,
						compactedMessages: projectedMessages,
						systemPrompt: compactionState?.system_prompt,
					})
				: undefined,
		);
		// Report carried context from what the new session actually accepted:
		// the host can reject the inherited state (e.g. stale anchor), and the
		// UI must not claim a carry-over that did not happen.
		const acceptedState = projectedMessages
			? await readCompactionState(activeSessionId)
			: undefined;
		return {
			forkedFromSessionId,
			newSessionId: activeSessionId,
			carriedWorkingContext: acceptedState
				? {
						workingContextMessages: acceptedState.messages.length,
						canonicalMessages: messages.length,
					}
				: undefined,
		};
	};

	const resumeSession = async (
		sessionId: string,
	): Promise<MessageWithMetadata[]> => {
		const manager = await ensureSessionManager();
		const sessionRecord = await manager.get(sessionId);
		if (!sessionRecord) {
			throw new Error(`Session ${sessionId} was not found.`);
		}
		const messages = await loadInteractiveResumeMessages(manager, sessionId);
		if (!messages || messages.length === 0) {
			throw new Error(`Session ${sessionId} has no messages to resume.`);
		}
		await stopCurrentSession();
		await startResumedSession(sessionId, messages);
		return messages;
	};

	/**
	 * Rebuild the subagent registry from persisted child-session rows after a
	 * resume (M3.3): historical agents appear read-only ("restored") with
	 * status/role/task/usage and a rebuilt transcript. Best-effort — any
	 * failure leaves the registry empty; live events keep working.
	 */
	const restoreSubAgentsFromDisk = async (sessionId: string): Promise<void> => {
		const manager = sessionManager;
		if (!manager || !sessionId) return;
		try {
			const rows = await manager.listSubagentSessions(sessionId);
			const snaps = await buildRestoredSubAgentSnapshots({
				rows,
				readTranscript: (childSessionId) =>
					manager.readMessages(childSessionId) as Promise<
						MessageWithMetadata[]
					>,
			});
			if (snaps.length > 0) {
				subAgentRegistry.restoreSnapshots(snaps);
				notifySubAgentListeners();
			}
		} catch (error) {
			input.config.logger?.log?.("Failed to restore subagent sessions", {
				sessionId,
				error,
				severity: "warn",
			});
		}
	};

	const compactCurrentSession = async (): Promise<{
		messagesBefore: number;
		messagesAfter: number;
		workingContextMessagesAfter?: number;
		compacted: boolean;
		contextEstimate?: { before: number; after: number };
	}> => {
		if (input.config.compaction?.enabled === false) {
			throw new Error(
				"Cannot compact because compaction is off for this session.",
			);
		}
		const manager = sessionManager;
		const sourceSessionId = activeSessionId;
		if (!manager || !sourceSessionId) {
			return { messagesBefore: 0, messagesAfter: 0, compacted: false };
		}
		const { messages, status } = await readCurrentMessages();
		if (status === "stale" || (status === "recovered" && !activeSessionId)) {
			return { messagesBefore: 0, messagesAfter: 0, compacted: false };
		}
		// If reading messages recovered the session, `messages` are the same messages
		// used to seed the replacement session, so it is safe to compact the current
		// active session with them.
		const messagesBefore = messages.length;
		if (messagesBefore === 0) {
			return { messagesBefore: 0, messagesAfter: 0, compacted: false };
		}
		// Scale-free before/after estimate of the request input, mirroring the
		// args manual compaction passes to the core pipeline (empty system
		// prompt/tools). Lets the status bar rescale its provider-reported
		// context size immediately after compaction instead of staying stale
		// until the next request.
		const estimateBefore = estimateRequestInputTokens({
			systemPrompt: "",
			messages: messages.filter(
				(message) => message.metadata?.displayOnly !== true,
			),
			tools: [],
		});
		const sessionRecord = await manager.get(sourceSessionId);
		if (sessionRecord?.status === "running") {
			throw new Error(
				"Cannot compact while the current turn is running. Wait for it to finish or abort it first.",
			);
		}
		let result: Awaited<ReturnType<typeof compactInteractiveMessages>>;
		const abortController = new AbortController();
		manualCompactionAbortController = abortController;
		try {
			result = await compactInteractiveMessages({
				config: input.config,
				providerSettingsManager: input.providerSettingsManager,
				sessionId: sourceSessionId,
				messages,
				abortSignal: abortController.signal,
			});
		} finally {
			if (manualCompactionAbortController === abortController) {
				manualCompactionAbortController = undefined;
			}
		}
		if (!result.compacted) {
			return {
				messagesBefore,
				messagesAfter: messagesBefore,
				compacted: false,
			};
		}
		if (!result.compactionState) {
			return {
				messagesBefore,
				messagesAfter: messagesBefore,
				compacted: false,
			};
		}
		const updated = await manager.updateSessionCompactionState(
			sourceSessionId,
			result.compactionState,
		);
		if (!updated.updated) {
			throw new Error("Compaction could not be saved. Try again.");
		}
		const estimateAfter = estimateRequestInputTokens({
			systemPrompt: "",
			messages: result.compactionState.messages,
			tools: [],
		});
		return {
			messagesBefore,
			messagesAfter: result.canonicalMessages.length,
			workingContextMessagesAfter: result.compactionState?.messages.length,
			compacted: true,
			...(estimateBefore > 0
				? {
						contextEstimate: {
							before: estimateBefore,
							after: estimateAfter,
						},
					}
				: {}),
		};
	};

	const getCheckpointData = async (): Promise<
		| {
				messages: MessageWithMetadata[];
				checkpointHistory: CheckpointEntry[];
		  }
		| undefined
	> => {
		if (!sessionManager || !activeSessionId) {
			return undefined;
		}
		const sessionRecord = await sessionManager.get(activeSessionId);
		if (!sessionRecord) {
			return undefined;
		}
		const checkpointHistory = readSessionCheckpointHistory(sessionRecord);
		const { messages, status } = await readCurrentMessages();
		if (status !== "read") {
			return undefined;
		}
		return { messages, checkpointHistory };
	};

	const restoreCheckpoint = async (
		runCount: number,
		restoreWorkspace: boolean,
	): Promise<
		{ newSessionId: string; messages: MessageWithMetadata[] } | undefined
	> => {
		const manager = sessionManager;
		if (!manager || !activeSessionId) {
			return undefined;
		}
		const sourceSessionId = activeSessionId;
		const restored = await manager.restore({
			sessionId: sourceSessionId,
			checkpointRunCount: runCount,
			cwd: input.config.cwd,
			restore: {
				messages: true,
				workspace: restoreWorkspace,
				omitCheckpointMessageFromSession: true,
			},
			start: {
				source: SessionSource.CLI,
				config: buildSessionConfig(),
				toolPolicies: input.config.toolPolicies,
				interactive: true,
				localRuntime: {
					onTeamRestored: () => {},
				},
			},
		});
		if (!restored.startResult || !restored.sessionId) {
			throw new Error("Checkpoint restore did not return a new session");
		}
		applyStartedSession(restored.startResult);
		if (restored.sessionId !== sourceSessionId) {
			try {
				await manager.stop(sourceSessionId);
			} catch (error) {
				input.config.logger?.log(
					"Failed to stop source session after restore",
					{
						sessionId: sourceSessionId,
						error,
						severity: "warn",
					},
				);
			}
		}
		const restoredMessages = restored.messages ?? [];
		return {
			newSessionId: restored.sessionId,
			messages: restoredMessages,
		};
	};

	const resetAbortRequest = (): void => {
		abortRequested = false;
	};

	const abortAll = (): boolean => {
		if (abortRequested || !sessionManager || !activeSessionId) {
			return false;
		}
		abortRequested = true;
		markAbortInProgress();
		manualCompactionAbortController?.abort(
			new Error("Interactive runtime abort requested"),
		);
		sessionManager
			.abort(activeSessionId, new Error("Interactive runtime abort requested"))
			.catch(() => {});
		return true;
	};

	let cleanupPromise: Promise<InteractiveExitSummary | undefined> | undefined;
	const cleanup = async (): Promise<InteractiveExitSummary | undefined> => {
		if (cleanupPromise) {
			return await cleanupPromise;
		}
		cleanupPromise = (async () => {
			shutdownRequested = true;
			let exitSummary: InteractiveExitSummary | undefined;
			try {
				await sessionManagerPromise?.catch(() => {});
				await startupPromise?.catch(() => {});
				await missingSessionRecoveryPromise?.catch(() => {});
			} finally {
				unsubscribeAgent();
				unsubscribePendingPrompts();
			}
			try {
				exitSummary = await getExitSummary();
				// Mark hooks shut down before session disposal so late abort/stop
				// emissions cannot dispatch over a closing hub transport.
				await runtimeHooks?.shutdown();
				await stopCurrentSession();
			} finally {
				if (sessionManager) {
					try {
						await sessionManager.dispose("cli_interactive_shutdown");
					} finally {
						sessionManager = undefined;
					}
				}
			}
			return exitSummary;
		})();
		return await cleanupPromise;
	};

	// --- Subagent API (used by the TUI subagents view) ---------------------
	// Every call degrades gracefully when the sub-agent control service is
	// unavailable (e.g. hub backend) or the session went away mid-call.

	const listSubAgents = async (): Promise<SubAgentInfo[]> => {
		try {
			const { sessionId, service } = getSubAgentService();
			const infos = await service.list({ sessionId });
			subAgentRegistry.applyLiveInfo(
				infos.map((info) => ({
					subAgentId: info.subAgentId,
					role: info.role,
					task: info.task,
				})) satisfies SubAgentLiveInfo[],
			);
			notifySubAgentListeners();
			return infos;
		} catch {
			return [];
		}
	};

	const getSubAgentSnapshots = (): SubAgentSnapshot[] =>
		subAgentRegistry.getSnapshots();

	/** Last model context the given agent saw (Active Context inspection). */
	const getSubAgentActiveContext = (subAgentId: string) =>
		activeContext.get(subAgentId);

	const subscribeSubAgentSnapshots = (listener: () => void): (() => void) => {
		subAgentListeners.add(listener);
		return () => {
			subAgentListeners.delete(listener);
		};
	};

	const readSubAgentConversation = async (
		subAgentId: string,
	): Promise<MessageWithMetadata[]> => {
		try {
			const { sessionId, service } = getSubAgentService();
			return (await service.readConversation({ sessionId, subAgentId })) ?? [];
		} catch {
			return [];
		}
	};

	const readSubAgentMemory = async (
		subAgentId: string,
	): Promise<SubAgentsMemorySnapshot | undefined> => {
		try {
			const { sessionId, service } = getSubAgentService();
			return await service.readMemory({ sessionId, subAgentId });
		} catch {
			return undefined;
		}
	};

	const sendToSubAgent = async (
		subAgentId: string,
		text: string,
	): Promise<{ delivered: boolean }> => {
		try {
			const { sessionId, service } = getSubAgentService();
			const result = await service.send({ sessionId, subAgentId, text });
			// Show the direct message in the subagent transcript regardless of
			// delivery (a drop is information the user needs to see).
			subAgentRegistry.recordUserMessage(subAgentId, text);
			notifySubAgentListeners();
			return { delivered: result.delivered };
		} catch {
			return { delivered: false };
		}
	};

	/**
	 * Orchestration-level worker start (M4 delegation): runs the session's
	 * own spawn pipeline (M3.3 context preparation → isolated worker →
	 * result envelope) without a model tool call, via the runtime host's
	 * `subAgents.spawn` (local host runs it in-process, hub host forwards it
	 * to the daemon — M7.1). Degrades to `unavailable` when the session is
	 * gone or the host has no spawn pipeline — callers never treat that as a
	 * successful delegation. The result envelope passes through untruncated.
	 */
	const spawnDelegatedWorker = async (input: {
		task: string;
		systemPrompt?: string;
		signal?: AbortSignal;
	}): Promise<SubAgentsSpawnResult> => {
		const manager = sessionManager;
		const sessionId = activeSessionId;
		if (!manager || !sessionId) {
			return { spawned: false, reason: "unavailable" };
		}
		try {
			return (
				(await manager.subAgents.spawn?.({ sessionId, ...input })) ?? {
					spawned: false,
					reason: "unavailable",
				}
			);
		} catch (error) {
			return { spawned: false, reason: "failed", error };
		}
	};

	const abortSubAgent = async (
		subAgentId: string,
	): Promise<{ aborted: boolean }> => {
		try {
			const { sessionId, service } = getSubAgentService();
			const result = await service.abort({
				sessionId,
				subAgentId,
				reason: "cancelled from subagents view",
			});
			return { aborted: result.aborted };
		} catch {
			return { aborted: false };
		}
	};

	return {
		getPluginCommandsApi: async () =>
			(await ensureSessionManager()).pluginCommands,
		ensureReady,
		listCoreSettings,
		toggleCoreSettings,
		sendCurrentTurn,
		updatePendingPrompt,
		getAccumulatedUsage,
		readCurrentMessages,
		restartEmpty,
		resetForNewSession,
		restartWithMessages,
		restartWithCurrentMessages,
		updateCurrentSessionConnection,
		resumeSession,
		forkCurrentSession,
		compactCurrentSession,
		getCheckpointData,
		restoreCheckpoint,
		applyMode,
		resetAbortRequest,
		abortAll,
		cleanup,
		getActiveSessionId: () => activeSessionId,
		isShutdownRequested: () => shutdownRequested,
		listSubAgents,
		getSubAgentSnapshots,
		getSubAgentActiveContext,
		subscribeSubAgentSnapshots,
		readSubAgentConversation,
		readSubAgentMemory,
		sendToSubAgent,
		spawnDelegatedWorker,
		abortSubAgent,
	};
}
