// ---------------------------------------------------------------------------
// M4 delegation turn orchestrator — the wiring-level composer the interactive
// submit path talks to. Reads the persisted delegation mode PER TURN
// (readDelegationModeGlobally, WP-A persistence), classifies the submission,
// resolves the pure decision, executes the always-mode worker pipeline, and
// returns the final turn prompt.
//
// Contract: mode "off" (the default) returns {kind:"unchanged"} without any
// I/O, so the interactive turn proceeds byte-identically to pre-M4 behavior.
// The standing mode addendum is injected once per mode activation (tracked in
// composer state, not per turn) so transcripts stay clean while mid-session
// /delegation changes still apply to the very next turn — no restart needed.
// ---------------------------------------------------------------------------

import {
	type GlobalDelegationMode,
	readDelegationModeGlobally,
} from "@cline/core";
import type { BasicLogMetadata } from "@cline/shared";
import {
	buildDelegationTurnAddendum,
	classifySubmissionKind,
	resolveDelegationDecision,
} from "./decision";
import {
	createCliWorkerPipeline,
	DelegationPipelineAbortedError,
	type DelegationReuseOutcome,
	type DelegationRuntimeSurface,
	type DelegationWorkerPipeline,
	setActiveDelegationAbort,
} from "./worker-pipeline";

export type DelegationTurnPlan =
	/** Keep the caller's prompt unchanged (off mode, deferred deliveries). */
	| { kind: "unchanged" }
	/** The submission was aborted inside the pipeline; report an aborted turn. */
	| { kind: "aborted" }
	/** Use this final prompt for the turn. */
	| { kind: "prompt"; prompt: string };

export interface DelegationTurnComposer {
	compose(input: {
		/** Post-buildUserInputMessage prompt (what the main agent would see). */
		userText: string;
		delivery?: "queue" | "steer";
		isRootInteractiveSession?: boolean;
		isControlMessage?: boolean;
		/** Image attachments cannot be handed to a text worker — route direct. */
		hasImageAttachments?: boolean;
		onStatus?: (text: string) => void;
	}): Promise<DelegationTurnPlan>;
	/** Abort an in-flight orchestration pipeline (TUI abort path). */
	abort(): boolean;
}

/**
 * Composed turn for a routed submission: the user's request plus the worker's
 * complete (untruncated) result, with the context-package provenance and the
 * finish reason surfaced when present.
 */
function buildDelegatedExecutionPrompt(input: {
	userText: string;
	workerText: string;
	packageId?: string;
	/** M6 context-strategy provenance (requested/used/warnings). */
	contextStrategy?: {
		requested?: string;
		used?: string;
		warnings?: string[];
	};
	finishReason?: string;
	source: "fresh-worker" | "existing-worker";
}): string {
	const provenance =
		input.source === "existing-worker"
			? "the already-running worker continued the task"
			: "an isolated worker executed the task";
	const packageNote = input.packageId
		? `\nContext package prepared for the worker: ${input.packageId}`
		: "";
	const strategyNote = input.contextStrategy
		? `\nContext strategy: requested=${input.contextStrategy.requested ?? "?"} used=${input.contextStrategy.used ?? "?"}${
				input.contextStrategy.warnings?.length
					? ` warnings=[${input.contextStrategy.warnings.join(" | ")}]`
					: ""
			}`
		: "";
	const statusNote =
		input.finishReason && input.finishReason !== "completed"
			? `\nWorker finish reason: ${input.finishReason}`
			: "";
	const body = [
		`[DELEGATED EXECUTION] mode=always — this request was routed to a delegated worker by the delegation orchestrator; ${provenance}.`,
		"The worker's complete, untruncated result follows. Compose the user-facing answer from this result; do not redo the work and do not spawn further agents for it. If the result is incomplete or failed, say so plainly and answer from what is available.",
		"",
		"<user_request>",
		input.userText,
		"</user_request>",
		"",
		"<worker_result>",
		input.workerText,
		"</worker_result>",
	].join("\n");
	return body + packageNote + strategyNote + statusNote;
}

export function createDelegationTurnComposer(input: {
	sessionRuntime: DelegationRuntimeSurface;
	logger?: { log?: (message: string, metadata?: BasicLogMetadata) => void };
	/** Injectable pipeline (tests); defaults to the CLI worker pipeline. */
	pipeline?: DelegationWorkerPipeline;
}): DelegationTurnComposer {
	const pipeline =
		input.pipeline ??
		createCliWorkerPipeline({ sessionRuntime: input.sessionRuntime });
	// Once-per-mode-activation addendum tracking: the addendum is prepended on
	// the first direct turn after the mode became active (or changed), and
	// again after the user toggles back through "off".
	let lastAddendumMode: GlobalDelegationMode | undefined;
	let inFlightAbort: AbortController | undefined;

	const readMode = (): GlobalDelegationMode => {
		try {
			return readDelegationModeGlobally();
		} catch {
			// Unreadable settings must never break the interactive turn.
			return "off";
		}
	};

	const applyAddendum = (userText: string, mode: GlobalDelegationMode) => {
		if (mode === "off") {
			lastAddendumMode = undefined;
			return undefined;
		}
		if (lastAddendumMode === mode) return undefined;
		lastAddendumMode = mode;
		const addendum = buildDelegationTurnAddendum(mode);
		return addendum ? `${addendum}\n\n${userText}` : userText;
	};

	const fallbackDirect = (
		turnInput: { userText: string; onStatus?: (text: string) => void },
		mode: GlobalDelegationMode,
		note: string,
		options?: { workerAttempted?: boolean },
	): DelegationTurnPlan => {
		turnInput.onStatus?.(`delegation: ${note} — handling directly`);
		input.logger?.log?.("M4 delegation fell back to a direct turn", { note });
		const prompt =
			applyAddendum(turnInput.userText, mode) ?? turnInput.userText;
		if (options?.workerAttempted) {
			// A worker already attempted this task: it may have made partial
			// changes to files or other external state before failing. The
			// direct turn must inspect and continue from the current state —
			// never blindly repeat non-idempotent actions.
			const caution =
				"[delegation:always] A delegated worker already attempted this task but did not return a usable result. It may have made partial changes to files or other external state. Inspect the current state first and continue or repair from it instead of repeating actions that must not run twice.";
			return { kind: "prompt", prompt: `${caution}\n\n${prompt}` };
		}
		return { kind: "prompt", prompt };
	};

	return {
		abort(): boolean {
			if (!inFlightAbort) return false;
			inFlightAbort.abort(new DelegationPipelineAbortedError());
			return true;
		},
		async compose(turnInput) {
			const mode = readMode();
			if (mode === "off") {
				lastAddendumMode = undefined;
				return { kind: "unchanged" };
			}
			const messageKind = classifySubmissionKind({
				message: turnInput.userText,
				delivery: turnInput.delivery,
				isRootInteractiveSession: turnInput.isRootInteractiveSession ?? true,
				isControlMessage: turnInput.isControlMessage,
			});
			// Deferred deliveries and structural traffic skip delegation and
			// skip the addendum entirely (byte-identical handling).
			if (messageKind !== "fresh-user-submission") {
				return { kind: "unchanged" };
			}
			// Image attachments cannot ride along into a text worker task.
			if (turnInput.hasImageAttachments) {
				return fallbackDirect(
					turnInput,
					mode,
					"image attachments stay with the main agent",
				);
			}
			const liveWorkerIds = await pipeline.listLiveWorkerIds();
			const decision = resolveDelegationDecision({
				mode,
				message: turnInput.userText,
				messageKind,
				hasLiveWorker: liveWorkerIds.length > 0,
				rootSessionOnly: true,
			});
			if (decision.route === "direct") {
				const prompt = applyAddendum(turnInput.userText, mode);
				return prompt ? { kind: "prompt", prompt } : { kind: "unchanged" };
			}
			const controller = new AbortController();
			inFlightAbort = controller;
			setActiveDelegationAbort(controller);
			// True once a worker run (fresh or reuse) was attempted for this
			// submission — the direct fallback then warns about possible
			// partial changes instead of implying a clean slate.
			let workerAttempted = false;
			try {
				if (decision.route === "delegate") {
					workerAttempted = true;
					turnInput.onStatus?.(
						"delegation: routing task to an isolated worker…",
					);
					const outcome = await pipeline.spawnWorker({
						task: turnInput.userText,
						signal: controller.signal,
					});
					turnInput.onStatus?.(
						`delegation: worker finished (${outcome.finishReason}) — composing answer`,
					);
					return {
						kind: "prompt",
						prompt: buildDelegatedExecutionPrompt({
							userText: turnInput.userText,
							workerText: outcome.workerText,
							packageId: outcome.packageId,
							contextStrategy: outcome.contextStrategy,
							finishReason: outcome.finishReason,
							source: "fresh-worker",
						}),
					};
				}
				// reuse-worker: follow-ups stay with the existing worker. The
				// hand-off itself is best-effort: if the worker no longer
				// accepts messages (settled between the liveness check and
				// the send), the submission starts ONE fresh worker through
				// the full context-preparation pipeline instead of falling
				// back to an inline redo — still at most one new spawn.
				const subAgentId = liveWorkerIds[0];
				if (!subAgentId) {
					return fallbackDirect(
						turnInput,
						mode,
						"live worker disappeared before hand-off",
						{ workerAttempted: true },
					);
				}
				turnInput.onStatus?.(
					`delegation: sending follow-up to existing worker ${subAgentId}…`,
				);
				workerAttempted = true;
				let outcome: DelegationReuseOutcome;
				try {
					outcome = await pipeline.reuseWorker({
						subAgentId,
						task: turnInput.userText,
						signal: controller.signal,
					});
				} catch (reuseError) {
					if (reuseError instanceof DelegationPipelineAbortedError) {
						throw reuseError;
					}
					turnInput.onStatus?.(
						"delegation: worker no longer available — starting a fresh worker…",
					);
					const fresh = await pipeline.spawnWorker({
						task: turnInput.userText,
						signal: controller.signal,
					});
					turnInput.onStatus?.(
						`delegation: fresh worker finished (${fresh.finishReason}) — composing answer`,
					);
					return {
						kind: "prompt",
						prompt: buildDelegatedExecutionPrompt({
							userText: turnInput.userText,
							workerText: fresh.workerText,
							packageId: fresh.packageId,
							finishReason: fresh.finishReason,
							source: "fresh-worker",
						}),
					};
				}
				if (!outcome.workerText) {
					return fallbackDirect(
						turnInput,
						mode,
						outcome.timedOut
							? `worker ${subAgentId} did not answer within the wait budget (follow-up was delivered; watch the subagents view)`
							: `worker ${subAgentId} produced no response`,
						{ workerAttempted: true },
					);
				}
				turnInput.onStatus?.(
					`delegation: worker ${subAgentId} answered — composing answer`,
				);
				return {
					kind: "prompt",
					prompt: buildDelegatedExecutionPrompt({
						userText: turnInput.userText,
						workerText: outcome.workerText,
						source: "existing-worker",
					}),
				};
			} catch (error) {
				if (error instanceof DelegationPipelineAbortedError) {
					return { kind: "aborted" };
				}
				// Pipeline failure → fallback to a normal direct main-agent
				// turn. Exactly one spawn attempt was made; never retried
				// here. When a worker already ran (or a reuse hand-off was
				// attempted), the fallback warns about possible partial
				// changes instead of implying a clean slate.
				return fallbackDirect(
					turnInput,
					mode,
					`worker pipeline failed (${error instanceof Error ? error.message : String(error)})`,
					{ workerAttempted },
				);
			} finally {
				inFlightAbort = undefined;
				setActiveDelegationAbort(undefined);
			}
		},
	};
}
