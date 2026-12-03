/**
 * M6 context fork — pure computation of the effective parent context a
 * forked worker inherits (Phase B).
 *
 * A fork must reproduce the context the PARENT would use for its next model
 * call — i.e. the live messages projected through the compaction sidecar,
 * never the raw full history:
 *
 *   effective = compactionState ? project(state, messages) : messages
 *
 * Every outcome is explicit (§5): when a compaction sidecar exists but no
 * longer projects onto the live transcript, the effective context cannot be
 * reproduced safely and the caller falls back to the `package` strategy
 * BEFORE any worker action. No token heuristics, no silent full-history
 * seeding.
 *
 * Isolation: the returned seed is a deep clone — later worker mutations
 * can never reach the parent's conversation store (§3).
 */

import type { MessageWithMetadata } from "@cline/shared";
import {
	projectSessionCompactionState,
	type SessionCompactionState,
} from "../../../session/models/session-compaction";

export interface ForkContextSource {
	/** The parent agent's live conversation at delegation time. */
	messages: readonly MessageWithMetadata[];
	/** The parent's active compaction sidecar, when a compaction ran. */
	compactionState?: SessionCompactionState | undefined;
}

export interface ForkContextSuccess {
	ok: true;
	/** Deep-cloned, model-ready seed for the worker's conversation store. */
	seedMessages: MessageWithMetadata[];
	/** Whether the compaction sidecar was projected onto the seed. */
	projection: "applied" | "not-needed";
}

export interface ForkContextFailure {
	ok: false;
	/**
	 * - `projection-failed`: a compaction sidecar exists but no longer
	 *   matches the live transcript — the effective context is not
	 *   reproducible → controlled fallback to `package` (§2/§5 class 1).
	 * - `unreadable-source`: the seed could not be deep-cloned.
	 */
	reason: "projection-failed" | "unreadable-source";
	message: string;
}

export type ForkContextOutcome = ForkContextSuccess | ForkContextFailure;

/**
 * True when the transcript ends with an assistant `tool_use` block whose
 * paired `tool_result` does not exist yet (§8, incomplete tool
 * interaction): at delegation time this is always the in-flight
 * spawn_agent call itself. Providers reject `tool_use` without its
 * `tool_result`, and the worker has no business seeing the parent's
 * in-flight tool call, so this tail is excluded from the seed.
 */
function endsWithInFlightToolUse(
	messages: readonly MessageWithMetadata[],
): boolean {
	const last = messages[messages.length - 1];
	if (!last || last.role !== "assistant" || typeof last.content === "string") {
		return false;
	}
	return last.content.some((block) => block.type === "tool_use");
}

export function computeForkContext(
	source: ForkContextSource,
): ForkContextOutcome {
	let effective: readonly MessageWithMetadata[];
	let projection: "applied" | "not-needed" = "not-needed";
	if (source.compactionState) {
		const projected = projectSessionCompactionState(
			source.compactionState,
			source.messages,
		);
		if (!projected) {
			return {
				ok: false,
				reason: "projection-failed",
				message:
					"compaction state does not project onto the live transcript; the parent's effective context cannot be reproduced",
			};
		}
		effective = projected;
		projection = "applied";
	} else {
		effective = source.messages;
	}
	if (endsWithInFlightToolUse(effective)) {
		effective = effective.slice(0, -1);
	}
	if (effective.length === 0) {
		// Nothing to fork yet (fresh parent): the worker starts from the
		// shared system prompt plus its task only — legal, never a failure.
		return { ok: true, seedMessages: [], projection };
	}
	try {
		return {
			ok: true,
			seedMessages: effective.map((message) => structuredClone(message)),
			projection,
		};
	} catch (error) {
		return {
			ok: false,
			reason: "unreadable-source",
			message: error instanceof Error ? error.message : String(error),
		};
	}
}
