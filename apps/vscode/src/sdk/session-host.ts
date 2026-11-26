import type {
	ClineCoreListHistoryOptions,
	ClineCoreStartInput,
	CompareCheckpointInput,
	CompareCheckpointResult,
	CoreSessionEvent,
	HookEventPayload,
	PendingPromptMutationResult,
	PendingPromptsDeleteInput,
	PendingPromptsListInput,
	PendingPromptsUpdateInput,
	RestoreInput,
	RestoreResult,
	SendSessionInput,
	SessionAccumulatedUsage,
	SessionCompactionState,
	SessionHistoryRecord,
	SessionPendingPrompt,
	SessionRecord,
	StartSessionInput,
	StartSessionResult,
	SubAgentInfo,
	SubAgentsAbortResult,
	SubAgentsMemorySnapshot,
	SubAgentsSendResult,
} from "@cline/core"
import type * as LlmsProviders from "@cline/llms"
import type { AgentResult } from "@cline/shared"

export interface SdkSessionHost {
	readonly runtimeAddress: string | undefined
	start(input: StartSessionInput): Promise<StartSessionResult>
	start(input: ClineCoreStartInput): Promise<StartSessionResult>
	send(input: SendSessionInput): Promise<AgentResult | undefined>
	getAccumulatedUsage(sessionId: string): Promise<SessionAccumulatedUsage | undefined>
	abort(sessionId: string, reason?: unknown): Promise<void>
	stop(sessionId: string): Promise<void>
	dispose(reason?: string): Promise<void>
	get(sessionId: string): Promise<SessionRecord | undefined>
	list(limit?: number, options?: Omit<ClineCoreListHistoryOptions, "limit">): Promise<SessionHistoryRecord[]>
	listHistory(options?: ClineCoreListHistoryOptions): Promise<SessionHistoryRecord[]>
	delete(sessionId: string): Promise<boolean>
	readMessages(sessionId: string): Promise<SdkInitialMessages>
	/**
	 * Like readMessages, but prefers the live in-memory conversation when the
	 * session is still resident, so an in-flight (or just-aborted) turn is not
	 * lost to the persisted transcript lagging behind.
	 */
	readLiveMessages?(sessionId: string): Promise<SdkInitialMessages>
	updateSessionCompactionState?(sessionId: string, state: SessionCompactionState): Promise<{ updated: boolean }>
	restore(input: RestoreInput): Promise<RestoreResult>
	/** Diffs a checkpoint snapshot against the current working tree. */
	compareCheckpoint?(input: CompareCheckpointInput): Promise<CompareCheckpointResult>
	update(
		sessionId: string,
		updates: {
			prompt?: string | null
			metadata?: Record<string, unknown> | null
			title?: string | null
		},
	): Promise<{ updated: boolean }>
	handleHookEvent(payload: HookEventPayload): Promise<void>
	pendingPrompts(action: "list", input: PendingPromptsListInput): Promise<SessionPendingPrompt[]>
	pendingPrompts(action: "update", input: PendingPromptsUpdateInput): Promise<PendingPromptMutationResult>
	pendingPrompts(action: "delete", input: PendingPromptsDeleteInput): Promise<PendingPromptMutationResult>
	subscribe(listener: (event: CoreSessionEvent) => void): () => void
	updateSessionModel?(sessionId: string, modelId: string): Promise<void>
	// M3.2 subagent observability & interaction (all optional: cloud hosts
	// without subagent support simply omit them).
	listSubAgents?(sessionId: string): Promise<SubAgentInfo[]>
	sendSubAgentMessage?(sessionId: string, subAgentId: string, text: string): Promise<SubAgentsSendResult>
	abortSubAgent?(sessionId: string, subAgentId: string, reason?: string): Promise<SubAgentsAbortResult>
	readSubAgentConversation?(sessionId: string, subAgentId: string): Promise<LlmsProviders.MessageWithMetadata[]>
	readSubAgentMemory?(sessionId: string, subAgentId: string): Promise<SubAgentsMemorySnapshot>
}

export type SdkInitialMessages = NonNullable<StartSessionInput["initialMessages"]>

/**
 * Reads the current conversation of a session. The persisted transcript is
 * written after Core reports a turn done, so a host that tracks live
 * sessions is asked for the in-memory conversation first; the persisted
 * transcript is the answer for a host that does not, or for a session that
 * is no longer resident. Every reader that maps a visible message to its
 * position in the conversation must use this, so that a lookup and the edit
 * it enables agree on which messages exist.
 */
export function readCurrentMessages(
	sessionHost: Pick<SdkSessionHost, "readMessages" | "readLiveMessages">,
	sessionId: string,
): Promise<SdkInitialMessages> {
	return sessionHost.readLiveMessages?.(sessionId) ?? sessionHost.readMessages(sessionId)
}
