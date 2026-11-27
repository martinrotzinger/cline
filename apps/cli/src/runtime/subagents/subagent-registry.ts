// ---------------------------------------------------------------------------
// Subagent runtime state assembled from the live AgentEvent stream.
//
// Every AgentEvent is stamped with agentId / parentAgentId by the SDK
// (emitLegacyEvent in session-runtime-orchestrator.ts). Events whose
// parentAgentId is non-null belong to a subagent spawned via the spawn_agent
// tool. The registry folds those events into per-subagent snapshots that the
// TUI subagents view renders (live streaming transcript, status, usage).
//
// Restored sessions (M3.3): when a CLI session is resumed, the interactive
// runtime rebuilds read-only snapshots from the persisted child-session rows
// via {@link SubAgentRegistry.restoreSnapshots}. Restored snapshots are
// flagged `restored`, never report status "running" (a stale running row was
// interrupted by the previous process exit → "interrupted"), and may have
// `usage: undefined` when no stats were persisted — the UI renders that as
// "unavailable" instead of inventing zeros.
//
// Pure and synchronous: the interactive runtime owns it, feeds it events
// before they reach the UI, and exposes snapshots via a subscription API.
// ---------------------------------------------------------------------------

import type { AgentEvent } from "@cline/core";

export type SubAgentStatus =
	| "running"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";

export type SubAgentTranscriptKind = "text" | "reasoning" | "tool" | "status";

export interface SubAgentTranscriptEntry {
	kind: SubAgentTranscriptKind;
	/** Display text (assistant text / reasoning / status note). */
	text: string;
	/** Tool name for kind === "tool". */
	toolName?: string;
	/** Tool call id for kind === "tool" (matches content_end events). */
	toolCallId?: string;
	/** Streaming flag: entry is still receiving updates. */
	streaming: boolean;
	/** Tool result summary once the tool call completes. */
	toolResult?: string;
	toolError?: boolean;
	/** Iteration number when the entry was produced (when known). */
	iteration?: number;
	ts: number;
}

export interface SubAgentUsage {
	inputTokens: number;
	outputTokens: number;
	cost: number;
}

export interface SubAgentSnapshot {
	subAgentId: string;
	parentAgentId: string;
	status: SubAgentStatus;
	/** Enriched from subAgents.list() live info when available. */
	role?: "context" | "worker";
	task?: string;
	firstSeenAt: number;
	lastActivityAt: number;
	/** Latest non-empty assistant text (for the list preview). */
	lastText?: string;
	iterations: number;
	/**
	 * Aggregate usage. Always present for live snapshots (starts at zero);
	 * `undefined` for restored agents without persisted stats — display
	 * "unavailable" rather than zeros.
	 */
	usage?: SubAgentUsage;
	entries: SubAgentTranscriptEntry[];
	/**
	 * True when the snapshot was reconstructed from persisted child-session
	 * rows on resume rather than folded from live events.
	 */
	restored?: boolean;
}

/**
 * Read-only snapshot reconstructed from persisted child-session rows on
 * resume (M3.3). Entries are rebuilt from the persisted transcript; status is
 * coerced so a restored agent never renders as running.
 */
export interface RestoredSubAgentSnapshot {
	subAgentId: string;
	parentAgentId?: string;
	status?: SubAgentStatus;
	role?: "context" | "worker";
	task?: string;
	firstSeenAt?: number;
	lastActivityAt?: number;
	lastText?: string;
	iterations?: number;
	usage?: SubAgentUsage;
	entries: SubAgentTranscriptEntry[];
}

/** Sub-agent info returned by SubAgentsServiceApi.list(). */
export interface SubAgentLiveInfo {
	subAgentId: string;
	role?: "context" | "worker";
	task?: string;
}

const MAX_ENTRIES_PER_SUBAGENT = 400;

export interface SubAgentRegistry {
	handleAgentEvent(event: AgentEvent): void;
	/**
	 * Fold an agent event from a team teammate (teamRole "teammate").
	 *
	 * Teammates are top-level delegated agents: their events carry an agentId
	 * but no parentAgentId, so they are routed here explicitly instead of
	 * passing the {@link isSubAgentEvent} gate.
	 */
	handleTeammateEvent(event: AgentEvent): void;
	/**
	 * Create a teammate snapshot up front (team agent id as key) so later
	 * task/role enrichment has something to attach to even before the first
	 * agent event arrives.
	 */
	ensureSnapshot(
		subAgentId: string,
		meta?: { role?: SubAgentLiveInfo["role"]; task?: string },
	): void;
	applyLiveInfo(infos: SubAgentLiveInfo[]): void;
	/** Record a user direct message in the subagent transcript. */
	recordUserMessage(subAgentId: string, text: string): void;
	/**
	 * Insert snapshots reconstructed from persisted child-session rows after a
	 * session resume (M3.3). Live snapshots win: an id that already exists is
	 * left untouched. Restored snapshots are flagged, terminal-only (a stale
	 * "running" status becomes "interrupted"), and keep `usage: undefined`
	 * when no stats were persisted.
	 */
	restoreSnapshots(snaps: RestoredSubAgentSnapshot[]): void;
	getSnapshots(): SubAgentSnapshot[];
	getSnapshot(subAgentId: string): SubAgentSnapshot | undefined;
	getVersion(): number;
	clear(): void;
}

export function isSubAgentEvent(event: AgentEvent): boolean {
	const parent = (event as { parentAgentId?: string | null }).parentAgentId;
	return typeof parent === "string" && parent.length > 0;
}

function statusFromDoneReason(reason: unknown): SubAgentStatus {
	const text = typeof reason === "string" ? reason.toLowerCase() : "";
	if (text.includes("abort") || text.includes("cancel")) {
		return "cancelled";
	}
	if (text.includes("error") || text.includes("fail")) {
		return "failed";
	}
	return "completed";
}

function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}…`;
}

/**
 * Human-readable one-line description of a tool call, shared by the live
 * event folder and the transcript restore path.
 */
export function describeToolCall(
	toolName: string | undefined,
	input: unknown,
): string {
	const name = toolName ?? "tool";
	let parsed: Record<string, unknown> | undefined;
	if (typeof input === "string") {
		try {
			parsed = JSON.parse(input) as Record<string, unknown>;
		} catch {
			return input.trim() ? `${name}(${truncate(input, 80)})` : name;
		}
	} else if (input && typeof input === "object") {
		parsed = input as Record<string, unknown>;
	}
	if (!parsed) return name;
	try {
		const parts = Object.entries(parsed)
			.slice(0, 3)
			.map(([key, value]) => {
				const text =
					typeof value === "string"
						? value
						: (JSON.stringify(value) ?? String(value));
				return `${key}=${truncate(text, 60)}`;
			});
		return parts.length > 0 ? `${name}(${parts.join(", ")})` : name;
	} catch {
		return name;
	}
}

export function createSubAgentRegistry(): SubAgentRegistry {
	const subAgents = new Map<string, SubAgentSnapshot>();
	let version = 0;

	const bump = () => {
		version += 1;
	};

	const getOrCreate = (
		event: AgentEvent & { agentId: string; parentAgentId?: string },
	): SubAgentSnapshot => {
		let snapshot = subAgents.get(event.agentId);
		if (!snapshot) {
			snapshot = {
				subAgentId: event.agentId,
				parentAgentId: event.parentAgentId ?? "",
				status: "running",
				firstSeenAt: Date.now(),
				lastActivityAt: Date.now(),
				iterations: 0,
				usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
				entries: [],
			};
			subAgents.set(event.agentId, snapshot);
			bump();
		}
		return snapshot;
	};

	const pushEntry = (
		snapshot: SubAgentSnapshot,
		entry: SubAgentTranscriptEntry,
	): void => {
		snapshot.entries.push(entry);
		if (snapshot.entries.length > MAX_ENTRIES_PER_SUBAGENT) {
			snapshot.entries.splice(
				0,
				snapshot.entries.length - MAX_ENTRIES_PER_SUBAGENT,
			);
		}
		bump();
	};

	const pushStatus = (snapshot: SubAgentSnapshot, text: string): void => {
		pushEntry(snapshot, {
			kind: "status",
			text,
			streaming: false,
			ts: Date.now(),
		});
	};

	const appendStreamingText = (
		snapshot: SubAgentSnapshot,
		kind: "text" | "reasoning",
		text: string,
		iteration?: number,
	): void => {
		if (!text) return;
		const last = snapshot.entries[snapshot.entries.length - 1];
		if (last?.streaming && last.kind === kind) {
			last.text += text;
			bump();
			return;
		}
		pushEntry(snapshot, {
			kind,
			text,
			streaming: true,
			iteration,
			ts: Date.now(),
		});
	};

	const finalizeTextEntries = (
		snapshot: SubAgentSnapshot,
		kinds: SubAgentTranscriptKind[],
	): void => {
		let changed = false;
		for (const entry of snapshot.entries) {
			if (entry.streaming && kinds.includes(entry.kind)) {
				entry.streaming = false;
				changed = true;
			}
		}
		if (changed) bump();
	};

	const foldEvent = (event: AgentEvent): void => {
		const typed = event as AgentEvent & {
			agentId: string;
			parentAgentId?: string;
			iteration?: number;
		};
		if (!typed.agentId) return;

		const snapshot = getOrCreate(typed);
		snapshot.lastActivityAt = Date.now();
		const iteration = typed.iteration;

		// SDK agent events are flat: the payload kind lives in
		// `contentType` (content_* events) and payload fields sit at the
		// top level (text / reasoning / toolName / toolCallId / input /
		// output / error). See sdk/packages/shared/src/agents/types.ts.
		const contentType = (event as { contentType?: string }).contentType;

		switch (event.type) {
			case "iteration_start": {
				snapshot.iterations = Math.max(
					snapshot.iterations,
					(iteration ?? 0) as number,
				);
				snapshot.status = "running";
				finalizeTextEntries(snapshot, ["text", "reasoning"]);
				break;
			}
			case "content_start": {
				if (contentType === "text") {
					appendStreamingText(
						snapshot,
						"text",
						(event as { text?: string }).text ?? "",
						iteration,
					);
				} else if (contentType === "reasoning") {
					const reasoningEvent = event as {
						reasoning?: string;
						text?: string;
					};
					appendStreamingText(
						snapshot,
						"reasoning",
						reasoningEvent.reasoning ?? reasoningEvent.text ?? "",
						iteration,
					);
				} else if (contentType === "tool") {
					const toolEvent = event as {
						toolName?: string;
						toolCallId?: string;
						input?: unknown;
					};
					finalizeTextEntries(snapshot, ["text", "reasoning"]);
					pushEntry(snapshot, {
						kind: "tool",
						text: describeToolCall(toolEvent.toolName, toolEvent.input),
						toolName: toolEvent.toolName,
						toolCallId: toolEvent.toolCallId,
						streaming: true,
						iteration,
						ts: Date.now(),
					});
				}
				break;
			}
			case "content_update": {
				// Flat events only stream updates for tools (partial output).
				if (contentType === "tool") {
					const toolEvent = event as {
						toolCallId?: string;
						toolName?: string;
						update?: unknown;
					};
					const toolEntry =
						snapshot.entries.find(
							(entry) =>
								entry.kind === "tool" &&
								entry.streaming &&
								(toolEvent.toolCallId
									? entry.toolCallId === toolEvent.toolCallId
									: entry.toolName === toolEvent.toolName),
						) ??
						snapshot.entries.find(
							(entry) => entry.kind === "tool" && entry.streaming,
						);
					if (toolEntry && toolEvent.update != null) {
						const text =
							typeof toolEvent.update === "string"
								? toolEvent.update
								: (JSON.stringify(toolEvent.update) ?? "");
						if (text) {
							toolEntry.toolResult = truncate(text, 400);
							bump();
						}
					}
				}
				break;
			}
			case "content_end": {
				if (contentType === "text") {
					appendStreamingText(
						snapshot,
						"text",
						(event as { text?: string }).text ?? "",
						iteration,
					);
					finalizeTextEntries(snapshot, ["text"]);
					const fullText = snapshot.entries
						.filter((entry) => entry.kind === "text")
						.map((entry) => entry.text)
						.join("");
					if (fullText.trim()) {
						snapshot.lastText = truncate(fullText.trim(), 400);
					}
				} else if (contentType === "reasoning") {
					const reasoningEvent = event as {
						reasoning?: string;
						text?: string;
					};
					appendStreamingText(
						snapshot,
						"reasoning",
						reasoningEvent.reasoning ?? reasoningEvent.text ?? "",
						iteration,
					);
					finalizeTextEntries(snapshot, ["reasoning"]);
				} else if (contentType === "tool") {
					const toolEvent = event as {
						toolName?: string;
						toolCallId?: string;
						output?: unknown;
						error?: string;
					};
					const toolEntry =
						snapshot.entries.find(
							(entry) =>
								entry.kind === "tool" &&
								entry.streaming &&
								(toolEvent.toolCallId
									? entry.toolCallId === toolEvent.toolCallId
									: entry.toolName === toolEvent.toolName),
						) ??
						snapshot.entries.find(
							(entry) => entry.kind === "tool" && entry.streaming,
						);
					if (toolEntry) {
						toolEntry.streaming = false;
						const output = toolEvent.output;
						if (typeof output === "string" && output.length > 0) {
							toolEntry.toolResult = truncate(output, 400);
						} else if (output != null) {
							try {
								toolEntry.toolResult = truncate(
									JSON.stringify(output) ?? "",
									400,
								);
							} catch {
								// non-serializable output — leave without result text
							}
						}
						toolEntry.toolError =
							typeof toolEvent.error === "string" && toolEvent.error.length > 0;
						bump();
					}
				}
				break;
			}
			case "usage": {
				const usageEvent = event as {
					inputTokens?: number;
					outputTokens?: number;
					cost?: number;
				};
				if (!snapshot.usage) {
					snapshot.usage = { inputTokens: 0, outputTokens: 0, cost: 0 };
				}
				snapshot.usage.inputTokens += usageEvent.inputTokens ?? 0;
				snapshot.usage.outputTokens += usageEvent.outputTokens ?? 0;
				snapshot.usage.cost += usageEvent.cost ?? 0;
				bump();
				break;
			}
			case "error": {
				const errorEvent = event as {
					error?: unknown;
					recoverable?: boolean;
				};
				const recoverable = errorEvent.recoverable !== false;
				const message =
					errorEvent.error instanceof Error
						? errorEvent.error.message
						: typeof errorEvent.error === "string"
							? errorEvent.error
							: "unknown error";
				pushStatus(
					snapshot,
					`error${recoverable ? " (recoverable)" : ""}: ${truncate(message, 300)}`,
				);
				if (!recoverable) {
					snapshot.status = "failed";
				}
				break;
			}
			case "done": {
				const doneEvent = event as {
					reason?: unknown;
					iterations?: number;
				};
				if (typeof doneEvent.iterations === "number") {
					snapshot.iterations = Math.max(
						snapshot.iterations,
						doneEvent.iterations,
					);
				}
				snapshot.status = statusFromDoneReason(doneEvent.reason);
				finalizeTextEntries(snapshot, ["text", "reasoning", "tool"]);
				const reasonSuffix =
					typeof doneEvent.reason === "string" && doneEvent.reason.length > 0
						? ` (${doneEvent.reason})`
						: "";
				pushStatus(snapshot, `subagent ${snapshot.status}${reasonSuffix}`);
				break;
			}
			default:
				break;
		}
	};

	const registry: SubAgentRegistry = {
		handleAgentEvent(event) {
			if (!isSubAgentEvent(event)) return;
			foldEvent(event);
		},
		handleTeammateEvent(event) {
			foldEvent(event);
		},

		ensureSnapshot(subAgentId, meta) {
			if (!subAgentId) return;
			let snapshot = subAgents.get(subAgentId);
			if (!snapshot) {
				snapshot = {
					subAgentId,
					parentAgentId: "",
					status: "running",
					firstSeenAt: Date.now(),
					lastActivityAt: Date.now(),
					iterations: 0,
					usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
					entries: [],
				};
				subAgents.set(subAgentId, snapshot);
				bump();
			}
			let changed = false;
			if (meta?.role && snapshot.role !== meta.role) {
				snapshot.role = meta.role;
				changed = true;
			}
			if (meta?.task && snapshot.task !== meta.task) {
				snapshot.task = meta.task;
				changed = true;
			}
			if (changed) bump();
		},

		applyLiveInfo(infos) {
			let changed = false;
			for (const info of infos) {
				const snapshot = subAgents.get(info.subAgentId);
				if (!snapshot) continue;
				if (info.role && snapshot.role !== info.role) {
					snapshot.role = info.role;
					changed = true;
				}
				if (info.task && snapshot.task !== info.task) {
					snapshot.task = info.task;
					changed = true;
				}
				// The live list only contains running subagents; a snapshot still
				// marked running that is missing from the list finished without a
				// done event — leave its status to the done/error event handlers.
			}
			if (changed) bump();
		},

		recordUserMessage(subAgentId, text) {
			let snapshot = subAgents.get(subAgentId);
			if (!snapshot) {
				// Direct message to a subagent we have not seen events for yet
				// (e.g. events were consumed before the view opened).
				snapshot = {
					subAgentId,
					parentAgentId: "",
					status: "running",
					firstSeenAt: Date.now(),
					lastActivityAt: Date.now(),
					iterations: 0,
					usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
					entries: [],
				};
				subAgents.set(subAgentId, snapshot);
			}
			snapshot.lastActivityAt = Date.now();
			pushEntry(snapshot, {
				kind: "status",
				text: `you → subagent: ${truncate(text.trim(), 300)}`,
				streaming: false,
				ts: Date.now(),
			});
		},

		getSnapshots() {
			return Array.from(subAgents.values()).sort(
				(a, b) => a.firstSeenAt - b.firstSeenAt,
			);
		},

		getSnapshot(subAgentId) {
			return subAgents.get(subAgentId);
		},

		restoreSnapshots(snaps) {
			let changed = false;
			for (const snap of snaps) {
				const subAgentId = snap.subAgentId?.trim();
				if (!subAgentId || subAgents.has(subAgentId)) continue;
				// A restored agent can never be running: the process that ran it
				// is gone. Stale "running" rows were interrupted by that exit.
				const status =
					!snap.status || snap.status === "running"
						? "interrupted"
						: snap.status;
				subAgents.set(subAgentId, {
					subAgentId,
					parentAgentId: snap.parentAgentId ?? "",
					status,
					...(snap.role ? { role: snap.role } : {}),
					...(snap.task ? { task: snap.task } : {}),
					firstSeenAt: snap.firstSeenAt ?? Date.now(),
					lastActivityAt: snap.lastActivityAt ?? snap.firstSeenAt ?? Date.now(),
					...(snap.lastText ? { lastText: snap.lastText } : {}),
					iterations: snap.iterations ?? 0,
					// No usage → the view renders "unavailable" (never fake zeros).
					...(snap.usage ? { usage: snap.usage } : {}),
					entries: snap.entries,
					restored: true,
				});
				changed = true;
			}
			if (changed) bump();
		},

		getVersion() {
			return version;
		},

		clear() {
			subAgents.clear();
			bump();
		},
	};

	return registry;
}
