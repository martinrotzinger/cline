// ---------------------------------------------------------------------------
// Restore of subagent snapshots from persisted child-session rows (M3.3).
//
// When a CLI session is resumed, the previous process's in-memory registry is
// gone. The SDK persists every subagent run as a child session row (sqlite)
// plus a transcript file; this module maps those rows back into read-only
// registry snapshots so the subagents view shows historical agents with
// status, role, task, aggregate usage and a rebuilt transcript.
//
// Read-side mirror of the SDK writer in
// sdk/packages/core/src/session/team/team-child-session-manager.ts:
//   metadata.subagentRole       → role
//   metadata.subagentUsage      → usage (absent → "unavailable", never zeros)
//   metadata.subagentIterations → iterations
//   metadata.contextPackageId   → (informational, not rendered)
//
// Restored snapshots never report "running": the process that ran them is
// gone, so stale running rows are displayed as "interrupted".
// ---------------------------------------------------------------------------

import type { SessionRecord } from "@cline/core";
import type { MessageWithMetadata } from "@cline/shared";
import {
	describeToolCall,
	type RestoredSubAgentSnapshot,
	type SubAgentStatus,
	type SubAgentTranscriptEntry,
	type SubAgentUsage,
} from "./subagent-registry";

/** Metadata keys written by the SDK's TeamChildSessionManager. */
interface SubagentRowMetadata {
	subagentRole?: unknown;
	subagentUsage?: unknown;
	subagentIterations?: unknown;
	contextPackageId?: unknown;
}

function readRowMetadata(
	metadata: Record<string, unknown> | undefined | null,
): SubagentRowMetadata {
	if (!metadata || typeof metadata !== "object") return {};
	return metadata as SubagentRowMetadata;
}

function readRowRole(value: unknown): "context" | "worker" | undefined {
	return value === "context" || value === "worker" ? value : undefined;
}

function readRowUsage(value: unknown): SubAgentUsage | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const raw = value as {
		inputTokens?: unknown;
		outputTokens?: unknown;
		totalCost?: unknown;
	};
	const inputTokens = typeof raw.inputTokens === "number" ? raw.inputTokens : 0;
	const outputTokens =
		typeof raw.outputTokens === "number" ? raw.outputTokens : 0;
	// An all-zero, cost-less blob is the synthetic error-path shape and stays
	// "unavailable" instead of showing misleading zeros.
	const hasSignal =
		inputTokens !== 0 ||
		outputTokens !== 0 ||
		typeof raw.totalCost === "number";
	if (!hasSignal) return undefined;
	return {
		inputTokens,
		outputTokens,
		cost: typeof raw.totalCost === "number" ? raw.totalCost : 0,
	};
}

function readRowIterations(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: undefined;
}

/**
 * Persisted session status → registry status. Non-terminal statuses become
 * undefined so the registry coerces them to "interrupted" (the agent cannot
 * still be running after a process restart).
 *
 * A terminal status carrying the stale-reconciler marker (dead external PID)
 * is also interrupted, not failed: the row was force-terminated because its
 * owning process disappeared (crash / SIGKILL) — spec M3.3/X.2 requires
 * restored subagents of a crashed process to surface as "interrupted".
 */
function statusFromRow(row: SessionRecord): SubAgentStatus | undefined {
	const marker = row.metadata?.terminal_marker;
	if (typeof marker === "string" && marker.length > 0) {
		return undefined;
	}
	switch (row.status) {
		case "completed":
			return "completed";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
		default:
			// idle / running / pending → interrupted via registry coercion
			return undefined;
	}
}

function parseTimestamp(value: string | undefined | null): number | undefined {
	if (!value) return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function truncateEntryText(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}…`;
}

const RESTORED_TEXT_LIMIT = 2000;
const RESTORED_TOOL_RESULT_LIMIT = 400;

function toolResultText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (Array.isArray(content)) {
		return content
			.map((part) =>
				part && typeof part === "object" && "text" in part
					? String((part as { text: unknown }).text)
					: `[${String((part as { type?: unknown } | null)?.type ?? "block")}]`,
			)
			.join(" ")
			.trim();
	}
	return "";
}

/**
 * Rebuild transcript entries from a persisted child transcript. Mirrors the
 * live event folder: assistant text/thinking become text/reasoning entries,
 * tool_use/tool_result pairs become tool entries with results attached.
 * User messages are skipped (the delegated task is shown as the snapshot's
 * task, matching the live view which does not stream subagent prompts).
 */
export function transcriptToRestoredEntries(
	messages: readonly MessageWithMetadata[],
): SubAgentTranscriptEntry[] {
	const entries: SubAgentTranscriptEntry[] = [];
	const toolEntryByCallId = new Map<string, SubAgentTranscriptEntry>();
	for (const message of messages) {
		if (message.metadata?.displayOnly === true) continue;
		if (message.role !== "assistant") continue;
		const ts =
			typeof message.ts === "number" && Number.isFinite(message.ts)
				? message.ts
				: Date.now();
		const parts = Array.isArray(message.content) ? message.content : [];
		for (const part of parts) {
			if (part.type === "text") {
				const text = part.text?.trim();
				if (text) {
					entries.push({
						kind: "text",
						text: truncateEntryText(text, RESTORED_TEXT_LIMIT),
						streaming: false,
						ts,
					});
				}
			} else if (part.type === "thinking") {
				const text = part.thinking?.trim();
				if (text) {
					entries.push({
						kind: "reasoning",
						text: truncateEntryText(text, RESTORED_TEXT_LIMIT),
						streaming: false,
						ts,
					});
				}
			} else if (part.type === "tool_use") {
				const entry: SubAgentTranscriptEntry = {
					kind: "tool",
					text: describeToolCall(part.name, part.input),
					toolName: part.name,
					toolCallId: part.id,
					streaming: false,
					ts,
				};
				entries.push(entry);
				if (part.id) {
					toolEntryByCallId.set(part.id, entry);
				}
			} else if (part.type === "tool_result") {
				// Usually carried on user-role messages (skipped above); handled
				// defensively here for stores that keep results inline.
				const entry = toolEntryByCallId.get(part.tool_use_id);
				const text = toolResultText(part.content);
				if (entry && text) {
					entry.toolResult = truncateEntryText(
						text,
						RESTORED_TOOL_RESULT_LIMIT,
					);
					entry.toolError = part.is_error === true;
				} else if (!entry && text) {
					entries.push({
						kind: "status",
						text: truncateEntryText(
							`${part.name ?? "tool"} result: ${text}`,
							RESTORED_TOOL_RESULT_LIMIT,
						),
						streaming: false,
						ts,
					});
				}
			}
		}
	}
	return entries;
}

/**
 * Latest non-empty assistant text from a persisted transcript (list preview),
 * matching what the live folder captures via content_end events.
 */
function lastTextFromMessages(
	messages: readonly MessageWithMetadata[],
): string | undefined {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		const parts = Array.isArray(message.content) ? message.content : [];
		const text = parts
			.filter((part) => part.type === "text")
			.map((part) => (part as { text?: string }).text ?? "")
			.join("")
			.trim();
		if (text) {
			return truncateEntryText(text, 400);
		}
	}
	return undefined;
}

export interface RestoreSubAgentRowInput {
	row: SessionRecord;
	/** Reads the persisted transcript for a child session id. */
	readTranscript: (sessionId: string) => Promise<MessageWithMetadata[]>;
}

/**
 * Map one persisted child-session row into a restored snapshot. Never
 * throws: transcript read failures degrade to an empty transcript.
 */
export async function restoreSubAgentSnapshotFromRow(
	input: RestoreSubAgentRowInput,
): Promise<RestoredSubAgentSnapshot | undefined> {
	const { row, readTranscript } = input;
	const subAgentId = row.agentId;
	if (!subAgentId) return undefined;
	let messages: MessageWithMetadata[] = [];
	try {
		messages = (await readTranscript(row.sessionId)) ?? [];
	} catch {
		messages = [];
	}
	const metadata = readRowMetadata(row.metadata);
	const startedAt = parseTimestamp(row.startedAt) ?? Date.now();
	const lastActivityAt =
		parseTimestamp(row.endedAt ?? undefined) ??
		parseTimestamp(row.updatedAt) ??
		startedAt;
	return {
		subAgentId,
		parentAgentId: row.parentAgentId ?? "",
		status: statusFromRow(row),
		role: readRowRole(metadata.subagentRole),
		task: row.prompt ?? undefined,
		firstSeenAt: startedAt,
		lastActivityAt,
		lastText: lastTextFromMessages(messages),
		iterations: readRowIterations(metadata.subagentIterations) ?? 0,
		usage: readRowUsage(metadata.subagentUsage),
		entries: transcriptToRestoredEntries(messages),
	};
}

/**
 * Build restored snapshots for all child rows of a resumed session, oldest
 * first. Failures are isolated per row so one broken row cannot break the
 * resume path.
 */
export async function buildRestoredSubAgentSnapshots(input: {
	rows: readonly SessionRecord[];
	readTranscript: (sessionId: string) => Promise<MessageWithMetadata[]>;
}): Promise<RestoredSubAgentSnapshot[]> {
	const snaps: RestoredSubAgentSnapshot[] = [];
	for (const row of input.rows) {
		try {
			const snap = await restoreSubAgentSnapshotFromRow({
				row,
				readTranscript: input.readTranscript,
			});
			if (snap) {
				snaps.push(snap);
			}
		} catch {
			// A broken row must not break the resume path.
		}
	}
	return snaps;
}
