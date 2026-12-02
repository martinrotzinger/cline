import { describe, expect, it } from "vitest";
import {
	buildDelegationTurnAddendum,
	classifySubmissionKind,
	type DelegationDecisionInput,
	isConversationOnlyMessage,
	resolveDelegationDecision,
} from "./decision";

function decide(
	overrides: Partial<DelegationDecisionInput> & { message: string },
): ReturnType<typeof resolveDelegationDecision> {
	return resolveDelegationDecision({
		mode: "always",
		messageKind: "fresh-user-submission",
		hasLiveWorker: false,
		rootSessionOnly: true,
		...overrides,
	});
}

describe("resolveDelegationDecision — three modes", () => {
	it("routes direct in mode off regardless of content", () => {
		expect(
			decide({ mode: "off", message: "implement the whole parser module" }),
		).toEqual({ route: "direct" });
	});

	it("routes direct in mode auto (model may delegate voluntarily)", () => {
		expect(
			decide({
				mode: "auto",
				message: "research the kline compaction strategy and summarize it",
			}),
		).toEqual({ route: "direct" });
	});

	it("delegates task-shaped work in mode always", () => {
		expect(
			decide({
				mode: "always",
				message:
					"Implement a red-black tree in src/tree.ts and add unit tests for it",
			}),
		).toEqual({ route: "delegate" });
	});

	it("delegates a work task that never mentions spawn_agent", () => {
		const decision = decide({
			mode: "always",
			message:
				"Fix the login redirect bug: after sign-in the app returns to /home instead of the originally requested page.",
		});
		expect(decision).toEqual({ route: "delegate" });
	});
});

describe("resolveDelegationDecision — L1 structural exemptions", () => {
	it.each([
		["deferred-delivery", "deferred-delivery" as const],
		["slash-command", "slash-command" as const],
		["control", "control" as const],
		["external", "external" as const],
	])("routes direct for kind %s even on task-shaped text", (_label, kind) => {
		expect(
			decide({ message: "implement the parser", messageKind: kind }),
		).toEqual({ route: "direct" });
	});

	it("routes direct for slash syntax surviving pre-turn consumption", () => {
		expect(
			classifySubmissionKind({
				message: "/unknown-command with args",
				isRootInteractiveSession: true,
			}),
		).toBe("slash-command");
	});

	it("classifies queue/steer deliveries as deferred", () => {
		expect(
			classifySubmissionKind({
				message: "implement the parser",
				delivery: "steer",
				isRootInteractiveSession: true,
			}),
		).toBe("deferred-delivery");
	});

	it("classifies non-root submissions as external", () => {
		expect(
			classifySubmissionKind({
				message: "implement the parser",
				isRootInteractiveSession: false,
			}),
		).toBe("external");
	});

	it("classifies normal submissions as fresh", () => {
		expect(
			classifySubmissionKind({
				message: "implement the parser",
				isRootInteractiveSession: true,
			}),
		).toBe("fresh-user-submission");
	});
});

describe("resolveDelegationDecision — recursion guard", () => {
	it("routes direct when the submission is not root-session-only", () => {
		expect(
			decide({
				message: "implement the parser",
				rootSessionOnly: false,
			}),
		).toEqual({ route: "direct" });
	});
});

describe("resolveDelegationDecision — L2 worker continuity", () => {
	it("reuses a live worker for a related follow-up instead of spawning", () => {
		expect(
			decide({
				message: "now also cover the edge cases from my last review note",
				hasLiveWorker: true,
			}),
		).toEqual({ route: "reuse-worker" });
	});

	it("keeps ambiguous short follow-ups with the live worker", () => {
		expect(
			decide({ message: "run the tests once more", hasLiveWorker: true }),
		).toEqual({ route: "reuse-worker" });
		expect(
			decide({
				message: "hänge noch eine zweite Zeile an",
				hasLiveWorker: true,
			}),
		).toEqual({ route: "reuse-worker" });
	});

	it("spawns a fresh worker for a new self-contained task even while a worker is live", () => {
		// Concrete new subject (file path), no anaphoric reference: reuse
		// must not depend merely on "some worker is running".
		expect(
			decide({
				message:
					"Create a file named report.md in the current directory containing the word DONE",
				hasLiveWorker: true,
			}),
		).toEqual({ route: "delegate" });
	});

	it("keeps chit-chat with the main agent even when a worker is live", () => {
		expect(decide({ message: "thanks!", hasLiveWorker: true })).toEqual({
			route: "direct",
		});
	});
});

describe("resolveDelegationDecision — L3 conversation gate", () => {
	it("does NOT spawn an agent for a simple clarifying question", () => {
		expect(decide({ message: "what does that setting do?" })).toEqual({
			route: "direct",
		});
	});

	it("keeps greetings, thanks, acks, and meta questions direct", () => {
		const conversational = [
			"hi",
			"hello there",
			"thanks!",
			"thank you",
			"danke",
			"ok",
			"sounds good",
			"continue",
			"who are you?",
			"what can you do?",
			"how do I build this?",
			"what did you change?",
			"Please continue",
		];
		for (const message of conversational) {
			expect(decide({ message })).toEqual({ route: "direct" });
		}
	});

	it("keeps short factual questions direct", () => {
		expect(decide({ message: "is the dev server still running?" })).toEqual({
			route: "direct",
		});
	});

	it("delegates questions headed by an imperative task verb", () => {
		expect(decide({ message: "Can you fix the flaky checkout test?" })).toEqual(
			{ route: "delegate" },
		);
		expect(
			decide({ message: "please research how the hub discovers the port" }),
		).toEqual({ route: "delegate" });
	});

	it("delegates multi-sentence and long instructions", () => {
		expect(
			decide({
				message:
					"We need a migration. First move the old settings reader, then adapt the tests, and finally document the new layout in the README.",
			}),
		).toEqual({ route: "delegate" });
	});

	it("delegates messages naming concrete files or code", () => {
		expect(
			decide({ message: "Look into src/runtime/prompt.ts and its imports" }),
		).toEqual({ route: "delegate" });
		expect(
			decide({ message: "why does this snippet throw?\n```ts\nfoo()\n```" }),
		).toEqual({ route: "delegate" });
	});

	it("treats empty input as conversational", () => {
		expect(isConversationOnlyMessage("   ")).toBe(true);
	});
});

describe("buildDelegationTurnAddendum", () => {
	it("returns an empty string for off (byte-identical prompts)", () => {
		expect(buildDelegationTurnAddendum("off")).toBe("");
	});

	it("describes voluntary spawn_agent delegation for auto", () => {
		const addendum = buildDelegationTurnAddendum("auto");
		expect(addendum).toContain("[delegation:auto]");
		expect(addendum).toContain("spawn_agent");
	});

	it("describes orchestration-level delegation for always", () => {
		const addendum = buildDelegationTurnAddendum("always");
		expect(addendum).toContain("[delegation:always]");
		expect(addendum).toContain("orchestration layer");
	});
});
