// ---------------------------------------------------------------------------
// M4 always-mode worker pipeline — the execution adapter between the pure
// delegation decision and the EXISTING M3.3 delegation machinery.
//
// Entry point choice (documented per design §2): the highest-level existing
// API is the session's own spawn pipeline — the exact `spawn_agent` tool the
// model uses (sdk/packages/core/src/runtime/host/local/spawn-tool.ts:
// prepareContext → persisted context package → createSubAgentTools →
// createDelegatedAgent → run → buildSubAgentResultEnvelope). It is surfaced
// additively for orchestration as `subAgents.spawn` on the local runtime host
// (same tool instance, same events, same lifecycle persistence, same UI
// binding). No higher-level CLI worker API exists (M3.3 acceptance tests
// drive workers through the model), so the tool-level handle IS the
// highest-level entry.
//
// Reuse-worker (L2) routes follow-up text into a live worker's control
// channel (M3.2 SubAgentControl.sendMessage — consumed at the worker's next
// model-request boundary) and collects the worker's response by watching the
// worker conversation until its run settles, bounded by a poll budget. All
// results pass through UNTRUNCATED.
// ---------------------------------------------------------------------------

import type { SubAgentsSpawnResult } from "@cline/core";

/** Structural subset of the interactive session runtime the pipeline needs. */
export interface DelegationRuntimeSurface {
	getActiveSessionId(): string;
	listSubAgents(): Promise<
		Array<{
			subAgentId: string;
			role?: "context" | "worker";
			running: boolean;
			task?: string;
		}>
	>;
	spawnDelegatedWorker(input: {
		task: string;
		systemPrompt?: string;
		signal?: AbortSignal;
	}): Promise<SubAgentsSpawnResult>;
	sendToSubAgent(
		subAgentId: string,
		text: string,
	): Promise<{ delivered: boolean }>;
	readSubAgentConversation(subAgentId: string): Promise<
		Array<{
			role?: string;
			content?: string | Array<{ type?: string; text?: string }>;
		}>
	>;
}

export interface DelegationSpawnOutcome {
	workerText: string;
	/** Context-preparation provenance (package id) when kline prepared one. */
	packageId?: string;
	/**
	 * M6 context-strategy provenance for observability: which strategy was
	 * requested, which was actually used, and any controlled-fallback
	 * warnings (e.g. "context fork unavailable: <reason>"). Surfaced in the
	 * [DELEGATED EXECUTION] note so strategy failures are diagnosable from
	 * the transcript alone.
	 */
	contextStrategy?: {
		requested?: string;
		used?: string;
		warnings?: string[];
	};
	finishReason: string;
}

export interface DelegationReuseOutcome {
	workerText?: string;
	subAgentId: string;
	/** True when the worker had not answered within the poll budget. */
	timedOut: boolean;
}
export interface DelegationWorkerPipeline {
	/** Start one isolated worker (M3.3 pipeline). Exactly one call per task. */
	spawnWorker(input: {
		task: string;
		signal?: AbortSignal;
	}): Promise<DelegationSpawnOutcome>;
	/** Route a follow-up task to the live worker and collect its response. */
	reuseWorker(input: {
		subAgentId: string;
		task: string;
		signal?: AbortSignal;
	}): Promise<DelegationReuseOutcome>;
	/** Live worker-role subagent ids (isRunning controls), freshest first. */
	listLiveWorkerIds(): Promise<string[]>;
}

/** Extract the assistant-readable text from a conversation message. */
export function extractMessageText(message: {
	role?: string;
	content?: string | Array<{ type?: string; text?: string }>;
}): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text ?? "")
		.join("\n")
		.trim();
}

function isAbortLikeError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.name === "AbortError" ||
			error.name === "AbortSignalAbortError" ||
			/abort/i.test(error.message))
	);
}

export class DelegationPipelineAbortedError extends Error {
	constructor() {
		super("Delegation pipeline aborted by the user.");
		this.name = "DelegationPipelineAbortedError";
	}
}

/** Default poll budget for collecting a reuse-worker response. */
const REUSE_POLL_TIMEOUT_MS = 5 * 60_000;
const REUSE_POLL_INTERVAL_MS = 2_000;

export function createCliWorkerPipeline(input: {
	sessionRuntime: DelegationRuntimeSurface;
	reusePollTimeoutMs?: number;
	reusePollIntervalMs?: number;
}): DelegationWorkerPipeline {
	const pollTimeoutMs = input.reusePollTimeoutMs ?? REUSE_POLL_TIMEOUT_MS;
	const pollIntervalMs = input.reusePollIntervalMs ?? REUSE_POLL_INTERVAL_MS;

	const listLiveWorkerIds = async (): Promise<string[]> => {
		try {
			const infos = await input.sessionRuntime.listSubAgents();
			return infos
				.filter((info) => info.running && (info.role ?? "worker") === "worker")
				.map((info) => info.subAgentId);
		} catch {
			// Degrade to "no live worker" — the decision then spawns fresh.
			return [];
		}
	};

	const sleep = (ms: number, signal?: AbortSignal) =>
		new Promise<void>((resolve, reject) => {
			const timer = setTimeout(resolve, ms);
			signal?.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					reject(new DelegationPipelineAbortedError());
				},
				{ once: true },
			);
		});

	return {
		listLiveWorkerIds,
		spawnWorker: async ({ task, signal }) => {
			const outcome = await input.sessionRuntime.spawnDelegatedWorker({
				task,
				signal,
			});
			if (!outcome.spawned) {
				if (outcome.reason === "failed" && isAbortLikeError(outcome.error)) {
					throw new DelegationPipelineAbortedError();
				}
				const detail =
					outcome.reason === "failed"
						? outcome.error instanceof Error
							? outcome.error.message
							: String(outcome.error ?? "unknown")
						: "spawn pipeline unavailable in this runtime";
				throw new Error(`Worker pipeline failed: ${detail}`);
			}
			// Untruncated pass-through: the envelope text is the worker's
			// complete self-authored report (M3: no result budget).
			return {
				workerText: outcome.output.text,
				packageId: outcome.output.contextPreparation?.packageId,
				...(outcome.output.contextStrategy
					? { contextStrategy: outcome.output.contextStrategy }
					: {}),
				finishReason: outcome.output.finishReason,
			};
		},
		reuseWorker: async ({ subAgentId, task, signal }) => {
			const baselineMessages = await input.sessionRuntime
				.readSubAgentConversation(subAgentId)
				.catch(() => []);
			const baselineCount = baselineMessages.length;
			const delivered = await input.sessionRuntime.sendToSubAgent(
				subAgentId,
				task,
			);
			if (!delivered.delivered) {
				// The worker settled before accepting the message — the caller
				// falls back to a direct main-agent turn (no second spawn).
				throw new Error(
					`Worker ${subAgentId} is no longer accepting messages.`,
				);
			}
			const deadline = Date.now() + pollTimeoutMs;
			while (Date.now() < deadline) {
				if (signal?.aborted) {
					throw new DelegationPipelineAbortedError();
				}
				await sleep(pollIntervalMs, signal);
				try {
					const live = await input.sessionRuntime.listSubAgents();
					const stillRunning = live.some(
						(info) => info.subAgentId === subAgentId && info.running,
					);
					if (stillRunning) continue;
					const messages =
						await input.sessionRuntime.readSubAgentConversation(subAgentId);
					const assistantTexts = messages
						.slice(baselineCount)
						.filter((message) => message.role === "assistant")
						.map(extractMessageText)
						.filter((text) => text.length > 0);
					if (assistantTexts.length > 0) {
						return {
							// Last assistant message after the follow-up — untruncated.
							workerText: assistantTexts.at(-1),
							subAgentId,
							timedOut: false,
						};
					}
					return { subAgentId, timedOut: false };
				} catch (error) {
					if (error instanceof DelegationPipelineAbortedError) throw error;
					// Transient read errors keep polling until the budget runs out.
				}
			}
			return { subAgentId, timedOut: true };
		},
	};
}

// ---------------------------------------------------------------------------
// Abort plumbing: an orchestration pipeline runs BETWEEN main-agent turns, so
// the session's own abort path cannot reach it. The interactive submit flow
// registers the in-flight controller here and the TUI abort callback invokes
// abortActiveDelegationPipeline() alongside sessionRuntime.abortAll().
// ---------------------------------------------------------------------------

let activeDelegationAbort: AbortController | undefined;

export function setActiveDelegationAbort(
	controller: AbortController | undefined,
): void {
	activeDelegationAbort = controller;
}

export function abortActiveDelegationPipeline(): boolean {
	if (!activeDelegationAbort) return false;
	activeDelegationAbort.abort(new DelegationPipelineAbortedError());
	return true;
}

export function isDelegationPipelineAborted(): boolean {
	return activeDelegationAbort?.signal.aborted ?? false;
}
