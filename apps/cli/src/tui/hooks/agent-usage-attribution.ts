import type { AgentEvent } from "@cline/core";
import { isTeammateAgentEvent } from "../../runtime/session-events";
import { isSubAgentEvent } from "../../runtime/subagents/subagent-registry";

/** Usage delta consumed by the session store's addUsageDelta. */
export interface AgentUsageDelta {
	inputTokens?: number;
	outputTokens?: number;
	cost?: number;
}

/**
 * Whether a usage event was emitted by a delegated agent rather than the
 * main agent. Both delegated paths are recognizable from metadata the
 * runtime already attaches to events — never from token magnitudes:
 *
 * - `spawn_agent` workers are nested agents, so every event they emit is
 *   stamped with a non-empty `parentAgentId` (the spawning agent's id,
 *   including for agents spawned by other workers).
 * - Team teammates are top-level delegated agents without a parentAgentId;
 *   the CLI runtime stamps their role onto usage events when forwarding
 *   them onto the main stream (see isTeammateAgentEvent).
 */
export function isDelegatedUsageEvent(event: AgentEvent): boolean {
	return (
		event.type === "usage" &&
		(isSubAgentEvent(event) || isTeammateAgentEvent(event))
	);
}

/**
 * Turn a usage event into the delta the session store consumes.
 *
 * Delegated agents contribute to the cumulative session cost but never to
 * the status bar's context occupancy: that display tracks the main agent's
 * own latest request input, so worker prompts must not overwrite it while
 * they run. Dropping `inputTokens` (instead of zeroing it) makes the store
 * keep its previous reading.
 */
export function usageDeltaFromAgentEvent(event: AgentEvent): AgentUsageDelta {
	if (event.type !== "usage") {
		return {};
	}
	return {
		inputTokens: isDelegatedUsageEvent(event) ? undefined : event.inputTokens,
		outputTokens: event.outputTokens,
		cost: event.cost,
	};
}
