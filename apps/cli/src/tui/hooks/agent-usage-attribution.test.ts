import type { AgentEvent } from "@cline/core";
import { describe, expect, it } from "vitest";
import { subscribeToAgentEvents } from "../../runtime/session-events";
import {
	accumulateUsageCost,
	accumulateUsageTokens,
} from "../contexts/session-context";
import {
	isDelegatedUsageEvent,
	usageDeltaFromAgentEvent,
} from "./agent-usage-attribution";

/**
 * Event forwarded through the interactive runtime's agent-event stream: the
 * payload's teamRole is what subscribeToAgentEvents uses to stamp teammate
 * usage events before they reach the UI.
 */
interface ForwardedEvent {
	teamRole?: "lead" | "teammate";
	event: AgentEvent;
}

const usageEvent = (fields: {
	agentId: string;
	parentAgentId?: string | null;
	inputTokens: number;
	outputTokens?: number;
	cost?: number;
}): AgentEvent => ({
	type: "usage",
	agentId: fields.agentId,
	parentAgentId: fields.parentAgentId ?? null,
	inputTokens: fields.inputTokens,
	outputTokens: fields.outputTokens ?? 100,
	...(fields.cost !== undefined ? { cost: fields.cost } : {}),
	totalInputTokens: fields.inputTokens,
	totalOutputTokens: fields.outputTokens ?? 100,
	...(fields.cost !== undefined ? { totalCost: fields.cost } : {}),
});

/** Pipe events through the real runtime subscribe path, as the UI sees them. */
function forwardThroughRuntime(events: ForwardedEvent[]): AgentEvent[] {
	const received: AgentEvent[] = [];
	const sessionManager = {
		subscribe: (listener: (event: unknown) => void) => {
			for (const forwarded of events) {
				listener({ type: "agent_event", payload: forwarded });
			}
			return () => {};
		},
	};
	subscribeToAgentEvents(sessionManager, (event) => {
		received.push(event);
	});
	return received;
}

describe("usage attribution for delegated agents", () => {
	it("classifies lead, spawn_agent worker, nested worker, and teammate usage by metadata", () => {
		const lead = usageEvent({
			agentId: "lead-agent",
			inputTokens: 24_194,
			cost: 0.01,
		});
		const worker = usageEvent({
			agentId: "worker-1",
			parentAgentId: "lead-agent",
			inputTokens: 93_606,
			cost: 0.02,
		});
		// spawn_agent within a spawn_agent: the grandchild's parentAgentId
		// points at the worker, not at the lead.
		const nested = usageEvent({
			agentId: "nested-1",
			parentAgentId: "worker-1",
			inputTokens: 47_745,
			cost: 0.03,
		});
		const teammateEvents = forwardThroughRuntime([
			{
				teamRole: "teammate",
				event: usageEvent({
					agentId: "runtime-teammate-1",
					inputTokens: 218_413,
					cost: 0.4,
				}),
			},
		]);
		expect(teammateEvents).toHaveLength(1);
		const teammate = teammateEvents[0];

		expect(isDelegatedUsageEvent(lead)).toBe(false);
		expect(isDelegatedUsageEvent(worker)).toBe(true);
		expect(isDelegatedUsageEvent(nested)).toBe(true);
		expect(isDelegatedUsageEvent(teammate)).toBe(true);

		// Main-agent usage updates the context-occupancy display.
		expect(usageDeltaFromAgentEvent(lead)).toEqual({
			inputTokens: 24_194,
			outputTokens: 100,
			cost: 0.01,
		});
		// Delegated usage contributes cost but keeps the previous reading:
		// inputTokens is dropped (not zeroed) so the store holds its value.
		const workerDelta = usageDeltaFromAgentEvent(worker);
		expect(workerDelta.inputTokens).toBeUndefined();
		expect(workerDelta.outputTokens).toBe(100);
		expect(workerDelta.cost).toBe(0.02);
		const nestedDelta = usageDeltaFromAgentEvent(nested);
		expect(nestedDelta.inputTokens).toBeUndefined();
		expect(nestedDelta.cost).toBe(0.03);
		const teammateDelta = usageDeltaFromAgentEvent(teammate);
		expect(teammateDelta.inputTokens).toBeUndefined();
		expect(teammateDelta.cost).toBe(0.4);
	});

	it("ignores non-usage events", () => {
		const iterationStart: AgentEvent = {
			type: "iteration_start",
			iteration: 1,
		};
		expect(isDelegatedUsageEvent(iterationStart)).toBe(false);
		expect(usageDeltaFromAgentEvent(iterationStart)).toEqual({});
	});

	it("keeps the main agent's context reading while delegated agents report, and accumulates all cost", () => {
		// Chronological interleave of the main agent's spawning request, three
		// concurrently running workers (one of which spawns a nested agent),
		// and a team teammate — mirroring the observed session where delegated
		// events spiked at ~200k tokens while the lead sat at 24k-53k.
		const stream = forwardThroughRuntime([
			{
				event: usageEvent({
					agentId: "lead-agent",
					inputTokens: 24_194,
					cost: 0.01,
				}),
			},
			{
				event: usageEvent({
					agentId: "worker-1",
					parentAgentId: "lead-agent",
					inputTokens: 93_606,
					cost: 0.02,
				}),
			},
			{
				event: usageEvent({
					agentId: "worker-2",
					parentAgentId: "lead-agent",
					inputTokens: 173_298,
					cost: 0.03,
				}),
			},
			{
				teamRole: "teammate",
				event: usageEvent({
					agentId: "runtime-teammate-1",
					inputTokens: 218_413,
					cost: 0.4,
				}),
			},
			{
				event: usageEvent({
					agentId: "nested-1",
					parentAgentId: "worker-2",
					inputTokens: 47_745,
					cost: 0.05,
				}),
			},
			{
				event: usageEvent({
					agentId: "worker-1",
					parentAgentId: "lead-agent",
					inputTokens: 9_120,
					cost: 0.01,
				}),
			},
		]);

		let tokens = 0;
		let cost = 0;
		const applyStream = (events: AgentEvent[]) => {
			for (const event of events) {
				const delta = usageDeltaFromAgentEvent(event);
				tokens = accumulateUsageTokens(tokens, delta);
				cost = accumulateUsageCost(cost, delta);
			}
		};

		applyStream(stream);

		// The display holds the main agent's own reading; none of the
		// delegated events (93k/173k/218k/47k/9k) moved it.
		expect(tokens).toBe(24_194);
		// Cost includes every agent's contribution.
		expect(cost).toBeCloseTo(0.52);

		// Only the main agent's next own request moves the display; a worker
		// reporting in between must not win the race for the reading.
		applyStream(
			forwardThroughRuntime([
				{
					event: usageEvent({
						agentId: "lead-agent",
						inputTokens: 31_451,
						cost: 0.02,
					}),
				},
				{
					event: usageEvent({
						agentId: "worker-1",
						parentAgentId: "lead-agent",
						inputTokens: 51_002,
						cost: 0.01,
					}),
				},
			]),
		);
		expect(tokens).toBe(31_451);
		expect(cost).toBeCloseTo(0.55);
	});

	it("folds delegated deltas at the store level without touching the token display", () => {
		expect(accumulateUsageTokens(24_194, { inputTokens: undefined })).toBe(
			24_194,
		);
		expect(accumulateUsageTokens(0, { inputTokens: 45_000 })).toBe(45_000);
		// Cost keeps accumulating for delegated work.
		expect(
			accumulateUsageCost(0.1, { inputTokens: undefined, cost: 0.4 }),
		).toBeCloseTo(0.5);
		expect(accumulateUsageCost(0.1, { inputTokens: undefined })).toBeCloseTo(
			0.1,
		);
	});
});
