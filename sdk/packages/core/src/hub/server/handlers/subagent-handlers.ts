// ---------------------------------------------------------------------------
// M7.1 — Sub-agent control over the hub protocol.
//
// The hub daemon already runs a `LocalRuntimeHost`, which is the single owner
// of the session's spawn pipeline, subagent controls and persistence. These
// handlers therefore do NOT implement any subagent management of their own:
// every command delegates straight to `ctx.sessionHost.subAgents` (the same
// service the in-process runtime host exposes) and only translates between the
// JSON envelope boundary and that service's typed inputs.
//
// Identity transport: `sessionId` addresses the parent session, `subAgentId`
// addresses exactly one delegated subagent of it. The service scopes every
// lookup by `sessionId`, so a subagent id belonging to another session (or to
// a concurrent run in the same workspace) can never be reached through the
// wrong parent.
// ---------------------------------------------------------------------------

import type {
	AgentFinishReason,
	HubCommandEnvelope,
	HubReplyEnvelope,
	MessageWithMetadata,
} from "@cline/shared";
import type { SpawnAgentOutput } from "../../../extensions/tools/team/spawn-agent-tool";
import type {
	SubAgentInfo,
	SubAgentsMemorySnapshot,
	SubAgentsRuntimeService,
	SubAgentsSpawnResult,
} from "../../../runtime/host/runtime-host";
import {
	asPlainRecord,
	errorReply,
	extractSessionId,
	type HubTransportContext,
	okReply,
} from "./context";

export const SUBAGENT_ABORTED_ERROR_CODE = "subagent_aborted";
/** Cancellation crossed the JSON boundary; the reason rides in the message. */
export const SUBAGENT_ABORT_REASON_PREFIX = "subagent_aborted: ";
export const SUBAGENTS_UNAVAILABLE_ERROR_CODE = "subagents_unavailable";
export const SUBAGENTS_UNAVAILABLE_MESSAGE =
	"Sub-agent control service is not available.";

function subAgentsOf(ctx: HubTransportContext) {
	return (
		ctx.sessionHost as HubTransportContext["sessionHost"] &
			Partial<SubAgentsRuntimeService>
	).subAgents;
}

function unavailableReply(envelope: HubCommandEnvelope): HubReplyEnvelope {
	return errorReply(
		envelope,
		SUBAGENTS_UNAVAILABLE_ERROR_CODE,
		SUBAGENTS_UNAVAILABLE_MESSAGE,
	);
}

function readString(
	record: Record<string, unknown> | undefined,
	key: string,
): string {
	const value = record?.[key];
	return typeof value === "string" ? value.trim() : "";
}

interface SubAgentAddress {
	sessionId: string;
	subAgentId: string;
}

/**
 * Reads the `(sessionId, subAgentId)` address of a subagent command. Both are
 * required: the service scopes lookups by session, so a bare subagent id could
 * match another parent's delegation.
 */
function readAddress(envelope: HubCommandEnvelope): SubAgentAddress {
	return {
		sessionId: extractSessionId(envelope),
		subAgentId: readString(envelope.payload, "subAgentId"),
	};
}

/** Returns an error reply when the address is incomplete, else undefined. */
function addressError(
	envelope: HubCommandEnvelope,
	command: string,
): HubReplyEnvelope | undefined {
	const { sessionId, subAgentId } = readAddress(envelope);
	if (!sessionId) {
		return errorReply(
			envelope,
			"invalid_session_id",
			`${command} requires a sessionId`,
		);
	}
	if (!subAgentId) {
		return errorReply(
			envelope,
			"invalid_subagent_id",
			`${command} requires a subAgentId`,
		);
	}
	return undefined;
}

export async function handleSessionSubAgentsList(
	ctx: HubTransportContext,
	envelope: HubCommandEnvelope,
): Promise<HubReplyEnvelope> {
	const sessionId = extractSessionId(envelope);
	if (!sessionId) {
		return errorReply(
			envelope,
			"invalid_session_id",
			"session.subagents.list requires a sessionId",
		);
	}
	const service = subAgentsOf(ctx);
	if (!service) return unavailableReply(envelope);
	const subAgents: SubAgentInfo[] = await service.list({ sessionId });
	return okReply(envelope, { sessionId, subAgents });
}

export async function handleSessionSubAgentsSend(
	ctx: HubTransportContext,
	envelope: HubCommandEnvelope,
): Promise<HubReplyEnvelope> {
	const addressErrorReply = addressError(envelope, "session.subagents.send");
	if (addressErrorReply) return addressErrorReply;
	const { sessionId, subAgentId } = readAddress(envelope);
	const text =
		typeof envelope.payload?.text === "string" ? envelope.payload.text : "";
	const service = subAgentsOf(ctx);
	if (!service) return unavailableReply(envelope);
	const result = await service.send({ sessionId, subAgentId, text });
	return okReply(envelope, {
		sessionId,
		subAgentId,
		delivered: result.delivered,
	});
}

export async function handleSessionSubAgentsAbort(
	ctx: HubTransportContext,
	envelope: HubCommandEnvelope,
): Promise<HubReplyEnvelope> {
	const addressErrorReply = addressError(envelope, "session.subagents.abort");
	if (addressErrorReply) return addressErrorReply;
	const { sessionId, subAgentId } = readAddress(envelope);
	const reason = readString(envelope.payload, "reason");
	const service = subAgentsOf(ctx);
	if (!service) return unavailableReply(envelope);
	const result = await service.abort({
		sessionId,
		subAgentId,
		...(reason ? { reason } : {}),
	});
	return okReply(envelope, {
		sessionId,
		subAgentId,
		aborted: result.aborted,
	});
}

export async function handleSessionSubAgentsConversation(
	ctx: HubTransportContext,
	envelope: HubCommandEnvelope,
): Promise<HubReplyEnvelope> {
	const addressErrorReply = addressError(
		envelope,
		"session.subagents.conversation",
	);
	if (addressErrorReply) return addressErrorReply;
	const { sessionId, subAgentId } = readAddress(envelope);
	const service = subAgentsOf(ctx);
	if (!service) return unavailableReply(envelope);
	const messages: MessageWithMetadata[] = await service.readConversation({
		sessionId,
		subAgentId,
	});
	return okReply(envelope, {
		sessionId,
		subAgentId,
		// The conversation is the worker's own context; it crosses the
		// boundary verbatim (structure preserved, nothing truncated).
		messages: JSON.parse(JSON.stringify(messages ?? [])) as unknown[],
	});
}

export async function handleSessionSubAgentsMemory(
	ctx: HubTransportContext,
	envelope: HubCommandEnvelope,
): Promise<HubReplyEnvelope> {
	const addressErrorReply = addressError(envelope, "session.subagents.memory");
	if (addressErrorReply) return addressErrorReply;
	const { sessionId, subAgentId } = readAddress(envelope);
	const service = subAgentsOf(ctx);
	if (!service) return unavailableReply(envelope);
	const memory: SubAgentsMemorySnapshot = await service.readMemory({
		sessionId,
		subAgentId,
	});
	return okReply(envelope, {
		sessionId,
		subAgentId,
		memory: asPlainRecord(JSON.parse(JSON.stringify(memory))) ?? {},
	});
}

const FINISH_REASONS = new Set<AgentFinishReason>([
	"completed",
	"max_iterations",
	"aborted",
	"mistake_limit",
	"error",
]);

function readFinishReason(value: unknown): AgentFinishReason {
	return typeof value === "string" &&
		FINISH_REASONS.has(value as AgentFinishReason)
		? (value as AgentFinishReason)
		: "error";
}

function readCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readStringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: [];
}

/**
 * Orchestration-level worker start over the hub (M4 delegation). Runs the
 * session's own spawn pipeline inside the daemon — the same
 * `prepareContext`/`prepareContextFork` → worker → result-envelope path a model
 * `spawn_agent` call uses — so the CLI delegation orchestrator gets identical
 * context preparation and persistence on the hub backend.
 *
 * Cancellation cannot cross the transport: the client's `AbortSignal` is
 * local. The daemon runs the spawn under its own controller and the client
 * cancels it by addressing the spawned worker with `session.subagents.abort`,
 * exactly like the subagents view does. An abort the daemon observes surfaces
 * as `subagent_aborted` instead of a generic spawn failure.
 */
export async function handleSessionSubAgentsSpawn(
	ctx: HubTransportContext,
	envelope: HubCommandEnvelope,
): Promise<HubReplyEnvelope> {
	const sessionId = extractSessionId(envelope);
	if (!sessionId) {
		return errorReply(
			envelope,
			"invalid_session_id",
			"session.subagents.spawn requires a sessionId",
		);
	}
	const task =
		typeof envelope.payload?.task === "string" ? envelope.payload.task : "";
	if (!task.trim()) {
		return errorReply(
			envelope,
			"invalid_subagent_task",
			"session.subagents.spawn requires a task",
		);
	}
	const systemPrompt =
		typeof envelope.payload?.systemPrompt === "string"
			? envelope.payload.systemPrompt
			: undefined;
	const service = subAgentsOf(ctx);
	if (!service?.spawn) {
		// No spawn pipeline in this hub. Report the same shape the local host
		// reports when it has none, so callers keep one code path.
		return okReply(envelope, { spawned: false, reason: "unavailable" });
	}
	const session = await ctx.sessionHost.getSession(sessionId).catch(() => {
		return undefined;
	});
	if (!session) {
		return errorReply(
			envelope,
			"session_not_found",
			`Unknown session: ${sessionId}`,
		);
	}
	try {
		const result: SubAgentsSpawnResult = await service.spawn({
			sessionId,
			task,
			...(systemPrompt ? { systemPrompt } : {}),
		});
		if (result.spawned) {
			return okReply(envelope, {
				spawned: true,
				// Result envelopes are already plain JSON; round-trip so the
				// transport never sees class instances.
				output: JSON.parse(JSON.stringify(result.output)) as Record<
					string,
					unknown
				>,
			});
		}
		if (result.reason === "failed") {
			const message =
				result.error instanceof Error
					? result.error.message
					: String(result.error ?? "worker run failed");
			return errorReply(envelope, "subagent_spawn_failed", message);
		}
		return okReply(envelope, { spawned: false, reason: result.reason });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		// A cancelled worker run is not a transport failure: the client maps
		// this code back to `spawned: false, reason: "failed"` with the abort
		// preserved, so the orchestration never mistakes it for success.
		return errorReply(
			envelope,
			SUBAGENT_ABORTED_ERROR_CODE,
			`${SUBAGENT_ABORT_REASON_PREFIX}${message}`,
		);
	}
}

/**
 * Rebuilds a spawn output from its JSON envelope payload. Fields that did not
 * survive as plain JSON are dropped rather than fabricated: an unparseable
 * finish reason degrades to `error` (never a silent "completed"), and a missing
 * structured envelope simply stays absent.
 */
export function parseHubSpawnOutput(
	value: Record<string, unknown> | undefined,
): SpawnAgentOutput {
	const usage = asPlainRecord(value?.usage) ?? {};
	const contextPreparation = asPlainRecord(value?.contextPreparation);
	const contextStrategy = asPlainRecord(value?.contextStrategy);
	const envelope = asPlainRecord(value?.envelope);
	return {
		text: typeof value?.text === "string" ? value.text : "",
		iterations: readCount(value?.iterations),
		finishReason: readFinishReason(value?.finishReason),
		usage: {
			inputTokens: readCount(usage.inputTokens),
			outputTokens: readCount(usage.outputTokens),
		},
		...(envelope
			? { envelope: envelope as unknown as SpawnAgentOutput["envelope"] }
			: {}),
		...(contextPreparation
			? {
					contextPreparation: {
						status: (contextPreparation.status ?? "skipped") as NonNullable<
							SpawnAgentOutput["contextPreparation"]
						>["status"],
						mode: (contextPreparation.mode ?? "self-retrieval") as NonNullable<
							SpawnAgentOutput["contextPreparation"]
						>["mode"],
						...(typeof contextPreparation.packageId === "string"
							? { packageId: contextPreparation.packageId }
							: {}),
						warnings: readStringArray(contextPreparation.warnings),
					},
				}
			: {}),
		...(contextStrategy
			? {
					contextStrategy: {
						requested: contextStrategy.requested as NonNullable<
							SpawnAgentOutput["contextStrategy"]
						>["requested"],
						used: contextStrategy.used as NonNullable<
							SpawnAgentOutput["contextStrategy"]
						>["used"],
						warnings: readStringArray(contextStrategy.warnings),
					},
				}
			: {}),
	};
}
