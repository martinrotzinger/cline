/**
 * M7: single, explicit resolution of a model's usable context budget.
 *
 * Before this module the codebase resolved limits ad hoc in three places
 * (`resolveEffectiveMaxInputTokens`, `resolveProviderMaxInputTokens`,
 * `resolveModelMaxInputTokens`) and each of them could answer `undefined`.
 * Auto-compaction treated `undefined` as "do not compact" ("an unknown model
 * limit is not evidence that the request is full"), which turned a missing
 * provider metadata field into an unbounded session: the MiMo session grew past
 * the provider's 262144-token window and died on
 * `litellm.ContextWindowExceededError`.
 *
 * Two properties are load-bearing here:
 *
 * 1. The answer is never `undefined`. An unknown limit yields a documented
 *    conservative budget plus a warning, so callers cannot accidentally skip
 *    the protection by receiving "no value".
 * 2. Every number carries its provenance. Compaction diagnostics and the CLI
 *    must be able to say *which* source produced the limit instead of
 *    presenting an internal default as a measured capability.
 */

export type ContextBudgetSource =
	/** Caller-configured limit (`ProviderSettings.contextWindow`, `maxInputTokens`, `modelInfo`). */
	| "user-explicit"
	/** Endpoint runtime metadata, e.g. LiteLLM `/v1/model/info` `max_input_tokens`. */
	| "provider-runtime"
	/** Model catalog entry (`knownModels`, models.dev, generated catalog). */
	| "model-metadata"
	/** Provider manifest default (built-in provider definition). */
	| "provider-default"
	/** Nothing known: documented conservative assumption, always exists. */
	| "conservative-fallback";

export interface ContextBudgetCandidate {
	/** Prompt/input budget in tokens, as reported by this source. */
	maxInputTokens?: number;
	/** Raw total window when the source reports one separately. */
	contextWindow?: number;
	/** Output-token reservation the source reports. */
	maxOutputTokens?: number;
}

export interface ContextBudgetInput {
	source: ContextBudgetSource;
	/** Only positive, finite values are accepted; anything else is treated as absent. */
	candidate?: ContextBudgetCandidate | undefined;
}

export interface ContextBudgetConflict {
	/** Source whose value was not used for the final limit. */
	source: ContextBudgetSource;
	value: number;
	/** Source and value that won. */
	winnerSource: ContextBudgetSource;
	winnerValue: number;
}

export interface ContextBudgetDiagnostics {
	/** Every source that contributed a usable value, in precedence order. */
	consideredSources: ContextBudgetSource[];
	/** Cross-source disagreements beyond the conflict threshold. */
	conflicts: ContextBudgetConflict[];
	/** Human-readable warnings; empty when the limit was fully known. */
	warnings: string[];
}

export interface ContextBudget {
	/** Usable prompt budget. Never zero, never unbounded. */
	maxInputTokens: number;
	/** Source that produced `maxInputTokens`. */
	source: ContextBudgetSource;
	/** Raw window of the winning source, when it reported one. */
	contextWindow?: number;
	/** Tokens reserved for the model's own output. */
	reservedOutputTokens: number;
	/** Extra headroom for tokenizer drift and provider request framing. */
	safetyReserveTokens: number;
	/** Estimated size of the upcoming turn (new user input plus tool results). */
	expectedNextTurnTokens: number;
	/** Full-request input count at which compaction must run. */
	effectiveTriggerTokens: number;
	/** True when no source reported a limit and the fallback was used. */
	conservative: boolean;
	details: ContextBudgetDiagnostics;
}

export interface ResolveContextBudgetOptions {
	/**
	 * Sources in precedence order (highest first). Callers pass whatever they
	 * actually have; missing sources are skipped.
	 */
	inputs: readonly ContextBudgetInput[];
	/** Configured safety reserve. Overrides the ratio-derived value when set. */
	safetyReserveTokens?: number;
	/** Observed size of the upcoming turn (previous turn's user + tool input). */
	expectedNextTurnTokens?: number;
	/** Trigger ratio for fully known limits. Default 0.9. */
	triggerRatio?: number;
	/**
	 * When set, the trigger is clamped down to `maxInputTokens - reserves` in
	 * addition to the ratio, so output plus the coming turn always fit.
	 *
	 * Defaults to `false`: the ratio policy stays the primary rule (0.9 of a
	 * known window), and reserves are reported for diagnostics. Auto compaction
	 * opts in, because an unbounded output plus the next turn is exactly the
	 * combination that produced the overflow this resolver addresses.
	 */
	enforceReserves?: boolean;
	/** Trigger ratio used when the budget is conservative. Default 0.7. */
	conservativeTriggerRatio?: number;
	/** Used when nothing is known. Default `BUDGET_FALLBACK_MAX_INPUT_TOKENS`. */
	fallbackMaxInputTokens?: number;
	/** Output tokens to reserve when no source reports any. Default 10% / 4k. */
	defaultOutputShare?: number;
	defaultOutputFloor?: number;
	/** Safety reserve as a share of the limit when no explicit value is given. */
	safetyReserveShare?: number;
	/** Safety reserve floor. */
	safetyReserveFloor?: number;
	/** Floor for the next-turn estimate. */
	minNextTurnTokens?: number;
}

/** Conservative budget used when no source knows the model's limit. */
export const BUDGET_FALLBACK_MAX_INPUT_TOKENS = 128_000;
/** Trigger ratio for a fully known limit. */
export const BUDGET_TRIGGER_RATIO = 0.9;
/**
 * Trigger ratio for a conservative budget. Lowered because an unknown limit
 * means the provider may be smaller than the assumption, so acting earlier is
 * the only safe response.
 */
export const BUDGET_CONSERVATIVE_TRIGGER_RATIO = 0.7;
/** Relative disagreement above which sources are reported as conflicting. */
export const BUDGET_CONFLICT_THRESHOLD = 0.2;
/**
 * Confidence assigned to the common "window without a separate input limit"
 * case. Providers that only publish `context_window` still have to leave room
 * for their own output, so the prompt budget is derived rather than assumed to
 * equal the window.
 */
export const BUDGET_CONTEXT_WINDOW_INPUT_RATIO = 0.9;
export const BUDGET_DEFAULT_OUTPUT_SHARE = 0.1;
export const BUDGET_DEFAULT_OUTPUT_FLOOR = 4_096;
export const BUDGET_SAFETY_RESERVE_SHARE = 0.05;
export const BUDGET_SAFETY_RESERVE_FLOOR = 8_192;
export const BUDGET_MIN_NEXT_TURN_TOKENS = 2_048;
/** Never let reserves consume more than this share of the window. */
const BUDGET_MAX_RESERVE_SHARE = 0.5;

export function isPositiveFiniteTokens(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function toPositiveTokens(value: unknown): number | undefined {
	return isPositiveFiniteTokens(value) ? value : undefined;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

/**
 * Resolve the effective prompt budget from ordered sources.
 *
 * Precedence: the first source that reports a value wins, and later sources can
 * only *lower* it. Two rules make this safe for the failure modes we actually
 * see:
 *
 * - A downstream source reporting a smaller limit lowers the budget. Live
 *   LiteLLM metadata (`mimo`: 180000) therefore wins over an optimistic
 *   upstream claim (262144), because the proxy is the component that enforces
 *   the limit.
 * - A source reporting something larger never raises the budget. Without this,
 *   a stale catalog entry could re-open a window the endpoint already rejected.
 */
export function resolveContextBudget(
	options: ResolveContextBudgetOptions,
): ContextBudget {
	const consideredSources: ContextBudgetSource[] = [];
	const conflicts: ContextBudgetConflict[] = [];
	const warnings: string[] = [];

	let winner: { source: ContextBudgetSource; value: number } | undefined;
	let winnerContextWindow: number | undefined;
	let reportedOutputTokens: number | undefined;

	for (const input of options.inputs) {
		const candidate = input.candidate;
		// `maxInputTokens` is an explicit prompt budget. A source that also reports
		// a total window is bounded by the smaller of the two: the window includes
		// the output the model must still be able to emit, so it can never be
		// larger than a trustworthy prompt budget. A source that reports *only* a
		// window still has to leave room for its own output, so derive the budget
		// from it rather than treating the window as fully usable.
		const explicitInput = toPositiveTokens(candidate?.maxInputTokens);
		const window = toPositiveTokens(candidate?.contextWindow);
		const reported =
			explicitInput === undefined
				? window !== undefined
					? window * BUDGET_CONTEXT_WINDOW_INPUT_RATIO
					: undefined
				: window === undefined
					? explicitInput
					: Math.min(explicitInput, window);
		if (reported !== undefined) {
			consideredSources.push(input.source);
			if (winner === undefined) {
				winner = { source: input.source, value: reported };
				winnerContextWindow = window;
			} else if (reported < winner.value) {
				if (
					(winner.value - reported) / winner.value >
					BUDGET_CONFLICT_THRESHOLD
				) {
					conflicts.push({
						source: winner.source,
						value: winner.value,
						winnerSource: input.source,
						winnerValue: reported,
					});
				}
				winner = { source: input.source, value: reported };
				winnerContextWindow = window;
			} else if (
				(reported - winner.value) / winner.value >
				BUDGET_CONFLICT_THRESHOLD
			) {
				conflicts.push({
					source: input.source,
					value: reported,
					winnerSource: winner.source,
					winnerValue: winner.value,
				});
			}
		}
		const output = toPositiveTokens(candidate?.maxOutputTokens);
		if (output !== undefined) {
			reportedOutputTokens =
				reportedOutputTokens === undefined
					? output
					: Math.min(reportedOutputTokens, output);
		}
	}

	const conservative = winner === undefined;
	const conservativeRatio =
		options.conservativeTriggerRatio ?? BUDGET_CONSERVATIVE_TRIGGER_RATIO;
	// A caller-supplied fallback keeps the legacy integral-token arithmetic so
	// auto compaction cannot disagree with the budget the gateway used.
	const fallback = toPositiveTokens(options.fallbackMaxInputTokens);
	const maxInputTokens =
		winner?.value ??
		(fallback === undefined ? undefined : Math.floor(fallback)) ??
		BUDGET_FALLBACK_MAX_INPUT_TOKENS;
	const source: ContextBudgetSource = winner?.source ?? "conservative-fallback";

	if (conservative) {
		warnings.push(
			`No source reported an input limit for this model; assuming ${maxInputTokens} tokens and compacting earlier (at ${Math.round(conservativeRatio * 100)}%). Configure an explicit context window or supply provider model metadata for an exact budget.`,
		);
	}
	for (const conflict of conflicts) {
		warnings.push(
			`Model limit conflict: ${conflict.source} reports ${conflict.value} tokens, ${conflict.winnerSource} reports ${conflict.winnerValue} tokens; using the smaller limit.`,
		);
	}

	// Reserves, in the order the window actually gets consumed: output the model
	// must be able to emit, then drift/framing headroom, then the coming turn.
	// None of them may be zero, because zero means "assume the provider needs no
	// room", which is exactly the assumption that failed in the incident.
	const reservedOutputTokens =
		reportedOutputTokens ??
		Math.max(
			Math.floor(
				maxInputTokens *
					(options.defaultOutputShare ?? BUDGET_DEFAULT_OUTPUT_SHARE),
			),
			options.defaultOutputFloor ?? BUDGET_DEFAULT_OUTPUT_FLOOR,
		);

	const safetyReserveTokens =
		toPositiveTokens(options.safetyReserveTokens) ??
		Math.max(
			Math.floor(
				maxInputTokens *
					(options.safetyReserveShare ?? BUDGET_SAFETY_RESERVE_SHARE),
			),
			options.safetyReserveFloor ?? BUDGET_SAFETY_RESERVE_FLOOR,
		);

	const minNextTurnTokens =
		options.minNextTurnTokens ?? BUDGET_MIN_NEXT_TURN_TOKENS;
	const expectedNextTurnTokens = clamp(
		toPositiveTokens(options.expectedNextTurnTokens) ?? minNextTurnTokens,
		minNextTurnTokens,
		// A single turn never claims more than a quarter of the window.
		Math.max(minNextTurnTokens, Math.floor(maxInputTokens * 0.25)),
	);

	const triggerRatio = clamp(
		conservative
			? conservativeRatio
			: (options.triggerRatio ?? BUDGET_TRIGGER_RATIO),
		0.05,
		1,
	);
	const ratioTriggerTokens = Math.floor(maxInputTokens * triggerRatio);
	const reserveCeiling = Math.floor(maxInputTokens * BUDGET_MAX_RESERVE_SHARE);
	const effectiveReserve = Math.min(
		reservedOutputTokens + safetyReserveTokens + expectedNextTurnTokens,
		reserveCeiling,
	);
	// The ratio alone cannot protect a request whose output allowance plus next
	// turn exceed what the ratio leaves free, so callers that must guarantee
	// headroom opt into subtracting the reserves. A bare 0.9 on a large window
	// would let an unbounded output plus the coming turn overflow before
	// compaction ever ran, which is the failure this module exists to prevent.
	const effectiveTriggerTokens = Math.max(
		1,
		options.enforceReserves === true
			? Math.min(ratioTriggerTokens, maxInputTokens - effectiveReserve)
			: ratioTriggerTokens,
	);

	return {
		maxInputTokens,
		source,
		...(winnerContextWindow !== undefined
			? { contextWindow: winnerContextWindow }
			: {}),
		reservedOutputTokens,
		safetyReserveTokens,
		expectedNextTurnTokens,
		effectiveTriggerTokens,
		conservative,
		details: { consideredSources, conflicts, warnings },
	};
}
