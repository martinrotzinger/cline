// ---------------------------------------------------------------------------
// M4 delegation decision core — PURE, fully unit-testable, zero I/O.
//
// Given the globally persisted delegation mode (GlobalDelegationMode, WP-A)
// and structural facts about an inbound interactive submission, decide how
// the turn is routed:
//
//   direct        → the main agent handles the turn as before (byte-identical
//                   when mode is "off"); optionally preceded by the mode's
//                   standing prompt addendum.
//   delegate      → orchestration runs the existing M3.3 worker pipeline
//                   (context preparation → isolated worker → result envelope)
//                   BEFORE the main agent's turn; the main agent only composes
//                   the user-facing answer from the worker's result.
//   reuse-worker  → a live worker exists; the new task text is routed to that
//                   worker's control channel instead of spawning a second one.
//
// Layered rules for mode "always":
//   L1 structural exemptions → direct: slash/control syntax, deferred
//       deliveries (queue/steer), control-channel messages (approvals,
//       resumes, internal prompts — these never arrive as fresh submissions
//       but are guarded anyway), and anything not originating in the root
//       interactive session (recursion guard; subagent turns never re-enter).
//   L2 worker continuity: a fresh submission while a worker is live is routed
//       to that worker ("reuse-worker") unless the message is clearly
//       conversation-only (L3) — chit-chat never interrupts a worker.
//   L3 conversation gate (no live worker): isConversationOnlyMessage() splits
//       short conversational traffic from task-shaped requests.
//
// Hard guarantees enforced here and by the caller: at most ONE new worker
// spawn per submission (the orchestrator performs a single pipeline call and
// never retries), and pipeline failures fall back to a normal direct
// main-agent turn (see orchestrator.ts).
// ---------------------------------------------------------------------------

import type { GlobalDelegationMode } from "@cline/core";

/** Structural classification of an inbound interactive submission. */
export type DelegationMessageKind =
	/** A fresh user submission in the root interactive session. */
	| "fresh-user-submission"
	/** Queue/steer delivery submitted while another run was live. */
	| "deferred-delivery"
	/** Slash/control syntax that survived pre-turn command consumption. */
	| "slash-command"
	/** Approval/steer/resume/internal control traffic (defensive guard). */
	| "control"
	/** Message not originating in the root interactive session. */
	| "external";

export type DelegationDecision =
	| { route: "direct" }
	| { route: "reuse-worker" }
	| { route: "delegate" };

export interface DelegationDecisionInput {
	mode: GlobalDelegationMode;
	message: string;
	messageKind: DelegationMessageKind;
	hasLiveWorker: boolean;
	/**
	 * True only when the submission enters through the root interactive
	 * session's submission path. False (or a non-fresh message kind) means
	 * the recursion guard applies: the turn is never routed to a worker,
	 * so delegated subagent turns can never re-enter this pipeline.
	 */
	rootSessionOnly: boolean;
}

/**
 * Structural classification for a submission arriving through the interactive
 * TUI's submit path. `isControlMessage` stays a parameter (rather than being
 * inferred here) because control traffic reaches the runtime through dedicated
 * callbacks (tool approvers, ask-question, resume) and never through the chat
 * submit path — the flag exists so future callers cannot misroute it.
 */
export function classifySubmissionKind(input: {
	message: string;
	delivery?: "queue" | "steer";
	isRootInteractiveSession: boolean;
	isControlMessage?: boolean;
}): DelegationMessageKind {
	if (!input.isRootInteractiveSession) return "external";
	if (input.isControlMessage) return "control";
	if (input.delivery) return "deferred-delivery";
	if (input.message.trimStart().startsWith("/")) return "slash-command";
	return "fresh-user-submission";
}
export function resolveDelegationDecision(
	input: DelegationDecisionInput,
): DelegationDecision {
	// Mode "off" is byte-identical legacy behavior: no routing, no prompts.
	if (input.mode === "off") {
		return { route: "direct" };
	}
	// Recursion guard: routing applies only to root interactive submissions.
	if (!input.rootSessionOnly) {
		return { route: "direct" };
	}
	// L1 — structural exemptions are handled by the main agent in every mode.
	if (input.messageKind !== "fresh-user-submission") {
		return { route: "direct" };
	}
	// Mode "auto" stays orchestration-passive: the model may voluntarily call
	// spawn_agent (existing tool); the prompt addendum nudges it to do so for
	// tool-heavy work.
	if (input.mode === "auto") {
		return { route: "direct" };
	}
	// Mode "always": pure conversational tokens (greetings, thanks, acks,
	// meta) stay with the main agent in every case. Everything else first
	// checks worker continuity (L2): a live worker keeps work that CONTINUES
	// its order; a new self-contained task always goes through its own
	// context-preparation pipeline (fresh isolated worker) — reuse never
	// depends merely on "some worker happens to be running". The context-free
	// L3 conversation gate runs after the affinity check so short follow-ups
	// that reference the live order are not misread as chit-chat.
	if (isPureConversationToken(input.message)) {
		return { route: "direct" };
	}
	if (input.hasLiveWorker && isTaskContinuation(input.message)) {
		return { route: "reuse-worker" };
	}
	if (isConversationOnlyMessage(input.message)) {
		return { route: "direct" };
	}
	return { route: "delegate" };
}

export function buildDelegationTurnAddendum(
	mode: GlobalDelegationMode,
): string {
	if (mode === "auto") {
		return "[delegation:auto] In this session you have the spawn_agent tool for delegating execution to an isolated worker with its own context. Prefer it for multi-step work that needs research, file exploration, builds, tests, or other tools: delegate the whole task in one spawn and compose your answer from the worker's report. Answer conversation, clarifying questions, and single-step lookups directly yourself, and never fragment one task into many parallel workers.";
	}
	if (mode === "always") {
		return "[delegation:always] Work execution in this session is delegated to isolated workers by the orchestration layer before your turn starts; worker results arrive in messages marked [DELEGATED EXECUTION]. Compose the user-facing answer from those results instead of redoing the work, and keep follow-ups on the worker already handling the task. Handle conversation, clarifying questions, and short factual questions directly yourself, and do not spawn agents on your own initiative.";
	}
	return "";
}

// ---------------------------------------------------------------------------
// L3 conversation gate — deterministic heuristic.
//
// Deliberately conservative: anything ambiguous counts as conversation-only
// and stays with the main agent (a missed delegation is recoverable — the
// user rephrases — while a wrongly spawned worker wastes a full agent run).
// The token lists cover English plus German tokens; extending them never
// changes control flow.
//
// Task-shaped signals (→ not conversation-only):
//   - code fences, file-path-like tokens, URLs (concrete artifacts/subjects)
//   - imperative task verbs anywhere in a statement
//   - delegation vocabulary (spawn/delegate/worker/subagent)
//   - long or multi-sentence instructions (>= 3 sentences, or > 25 words)
//   - a question whose post-politeness head starts with an imperative verb
//     ("can you fix …?" is work; "how do I build …?" is meta guidance)
// ---------------------------------------------------------------------------

const CODE_FENCE_PATTERN = /^[ \t]*```/m;

const PATH_LIKE_PATTERN =
	/(?:^|[\s("'`/])((?:\/|~\/|\.{1,2}\/)[^\s"'`]+|[A-Za-z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|yml|yaml|toml|css|scss|html|py|go|rs|sh|bash|zsh|sql|proto|lock))(?:$|[\s)"'`,.:;!?])/;

const URL_PATTERN = /https?:\/\/\S+/;

const DELEGATION_VOCABULARY_PATTERN =
	/\b(spawn[_ ]?agent|spawn|delegate|delegation|worker|subagent|sub-agent)\b/i;

/** Imperative task verbs; word-boundary matched. */
const TASK_VERB_SOURCE =
	"implement|refactor|rewrite|restructure|migrate|port|debug|fix|repair|patch|hotfix|build|compile|bundle|create|write|draft|generate|scaffold|add|insert|remove|delete|drop|replace|update|upgrade|downgrade|bump|install|uninstall|configure|set[ -]?up|setup|deploy|ship|release|publish|run|execute|start|stop|restart|test|verify|validate|check|lint|format|research|investigate|analyze|analyse|explore|review|audit|summarize|summarise|document|translate|optimize|optimise|profile|benchmark|measure|reproduce|extend|extract|split|rename|move|copy|clone|fetch|download|scrape|crawl|revert|cherry[ -]?pick|merge|rebase|clean[ -]?up|cleanup";

const TASK_VERB_PATTERN = new RegExp(`\\b(?:${TASK_VERB_SOURCE})\\b`, "i");

/** Imperative task verb heading a (politeness-stripped) question. */
const TASK_VERB_HEAD_PATTERN = new RegExp(`^(?:${TASK_VERB_SOURCE})\\b`, "i");

/** Politeness/lead-in tokens stripped before the imperative-head check. */
const LEAD_IN_PATTERN =
	/^(?:(?:please|pls|hey|hi|hello|hallo|bitte|kannst du|könnt ihr|can you|could you|would you|will you|can u|i need you to|i want you to|i'd like you to|i would like you to|lets|let's|let us)\s+)+/i;

/** Pure conversational tokens: greetings, thanks, acks, cues, meta. */
const CONVERSATION_TOKEN_PATTERN =
	/^(?:hi+|hey+|hello+|yo+|hallo|servus|moin|good\s+(?:morning|afternoon|evening)|guten\s+(?:morgen|tag|abend)|thanks|thank\s+you|thx|ty|danke|vielen\s+dank|besten\s+dank|merci|ok|okay|k|kk|cool|nice|great|perfect|awesome|super|top|toll|prima|alles\s+klar|klingt\s+gut|sounds\s+good|makes\s+sense|got\s+it|gotcha|understood|verstanden|will\s+do|noted|continue|go\s+on|go\s+ahead|proceed|weiter|mach\s+weiter|next|help|what\s+can\s+you\s+do|who\s+are\s+you|what\s+is\s+this|how\s+does\s+(?:this|that)\s+work|was\s+kannst\s+du|wer\s+bist\s+du|was\s+ist\s+(?:das|hier))[\s!.?]*$/i;

function countWords(text: string): number {
	const trimmed = text.trim();
	if (!trimmed) return 0;
	return trimmed.split(/\s+/).length;
}

function countSentences(text: string): number {
	return text
		.split(/[.!?]+(?:\s|$)/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0).length;
}

/**
 * True when the message is pure conversation / a short clarifying or factual
 * question that the main agent should answer directly without spawning a
 * worker. See the block comment above for the exact rule set.
 */
export function isConversationOnlyMessage(message: string): boolean {
	const text = message.trim();
	if (!text) return true;
	// Pure conversational tokens (greeting/thanks/ack/continuation/meta).
	if (CONVERSATION_TOKEN_PATTERN.test(text)) return true;
	// Concrete artifacts and research subjects are always task-shaped.
	if (CODE_FENCE_PATTERN.test(message)) return false;
	if (URL_PATTERN.test(text)) return false;
	if (PATH_LIKE_PATTERN.test(text)) return false;
	if (DELEGATION_VOCABULARY_PATTERN.test(text)) return false;

	// Long or multi-sentence instructions are task-shaped regardless of form.
	if (countWords(text) > 25) return false;
	if (!text.endsWith("?")) {
		if (countSentences(text) >= 3) return false;
		// Imperative statements ("fix the login bug") are work requests.
		if (TASK_VERB_PATTERN.test(text)) return false;
		return true;
	}
	// Questions: only a request headed by an imperative task verb (optionally
	// behind stacked politeness lead-ins) is work; everything else — including
	// meta questions like "how do I build this?" — stays conversational.
	const head = text.replace(LEAD_IN_PATTERN, "");
	return !TASK_VERB_HEAD_PATTERN.test(head);
}

// ---------------------------------------------------------------------------
// L2 task-affinity gate — deterministic, conservative, no task keywords.
//
// A live worker keeps only work that CONTINUES its order; a new self-contained
// task must go through its own context-preparation pipeline (fresh worker).
// The signals are closed-class linguistic markers (anaphora and continuation
// connectives) that detect REFERENCES TO PRIOR CONTEXT — never task-specific
// keyword lists. Default is continuation (conservative per the M4 contract:
// follow-ups stay with the existing worker whenever possible; spawning
// additional agents unnecessarily is the failure mode to avoid).
//
//   continuation (→ reuse): any anaphoric reference or continuation
//       connective ("also update its tests", "hänge noch eine Zeile an"),
//       and — conservatively — everything ambiguous.
//   new task (→ fresh worker): a concrete NEW subject (code fence, URL, file
//       path) or a long/multi-sentence instruction, in both cases WITHOUT
//       any anaphoric reference.
// ---------------------------------------------------------------------------

const ANAPHORA_PATTERN = new RegExp(
	[
		// English closed-class anaphora and continuation connectives.
		"\\b(?:it|its|itself|this|that|these|those|they|them|their|theirs|same|above|aforementioned|also|additionally|plus|furthermore|moreover|likewise|again|further|next|then|now|continue|continuing|afterward|afterwards|too|still|yet|another|other|rest|remaining|instead|there|here)\\b",
		// German closed-class anaphora and continuation connectives.
		"\\b(?:dessen|deren|dabei|daran|damit|dazu|dorthin|dieselbe|dieselben|gleiche[nr]?m?|ebenfalls|auch|außerdem|zusätzlich|dann|danach|anschließend|weiter|weiterhin|erneut|wieder|stattdessen|noch)\\b",
	].join("|"),
	"i",
);

/**
 * True for pure conversational tokens (greetings, thanks, acks, meta cues).
 * These stay with the main agent even when a worker is live — they never
 * reach a worker's control channel.
 */
export function isPureConversationToken(message: string): boolean {
	const text = message.trim();
	return text.length > 0 && CONVERSATION_TOKEN_PATTERN.test(text);
}

/**
 * True when the message plausibly continues the live worker's existing order
 * rather than starting a new self-contained one. See the block comment above.
 */
export function isTaskContinuation(message: string): boolean {
	const text = message.trim();
	if (!text) return true;
	if (ANAPHORA_PATTERN.test(text)) return true;
	// A concrete new subject with no reference to prior context is a new task.
	if (
		CODE_FENCE_PATTERN.test(message) ||
		URL_PATTERN.test(text) ||
		PATH_LIKE_PATTERN.test(text)
	) {
		return false;
	}
	// Long/multi-sentence instructions read as self-contained new orders.
	if (countWords(text) > 25 || countSentences(text) >= 3) return false;
	// Ambiguous short messages stay with the live worker.
	return true;
}
