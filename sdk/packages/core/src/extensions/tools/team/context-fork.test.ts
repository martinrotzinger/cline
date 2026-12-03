import type { MessageWithMetadata } from "@cline/shared";
import { describe, expect, it } from "vitest";
import { createSessionCompactionState } from "../../../session/models/session-compaction";
import { computeForkContext } from "./context-fork";

function msg(
	id: string,
	role: "user" | "assistant",
	content: string,
): MessageWithMetadata {
	return { id, role, content } as MessageWithMetadata;
}

describe("computeForkContext (M6)", () => {
	it("forks the live history as a deep-cloned snapshot without compaction", () => {
		const messages = [
			msg("u1", "user", "initial task"),
			msg("a1", "assistant", "worked on it"),
			msg("u2", "user", "thanks"),
		];
		const outcome = computeForkContext({ messages });

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.projection).toBe("not-needed");
		expect(outcome.seedMessages.map((m) => m.id)).toEqual(["u1", "a1", "u2"]);

		// Isolation (§3): the seed is a snapshot — mutating it can never
		// reach the parent's live store.
		expect(outcome.seedMessages[0]).not.toBe(messages[0]);
		(outcome.seedMessages[0] as { content: string }).content = "mutated";
		expect(messages[0].content).toBe("initial task");
	});

	it("projects the compaction sidecar so the worker gets the parent's effective context", () => {
		const sourceMessages = [
			msg("u1", "user", "original detail one"),
			msg("a1", "assistant", "answer one"),
			msg("u2", "user", "original detail two"),
			msg("a2", "assistant", "answer two"),
		];
		const compacted = [msg("c1", "user", "[compacted summary]")];
		const compactionState = createSessionCompactionState({
			sourceMessages,
			compactedMessages: compacted,
		});
		// Live transcript: compacted prefix followed by post-compaction turns.
		const messages = [...sourceMessages, msg("u3", "user", "after compaction")];

		const outcome = computeForkContext({ messages, compactionState });

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.projection).toBe("applied");
		// Effective context = compacted projection + the post-compaction tail —
		// exactly what the parent's next model call would send (§2).
		expect(outcome.seedMessages.map((m) => m.id)).toEqual(["c1", "u3"]);
	});

	it("fails with projection-failed when the sidecar no longer matches the transcript", () => {
		const sourceMessages = [
			msg("u1", "user", "original"),
			msg("a1", "assistant", "answer"),
		];
		const compactionState = createSessionCompactionState({
			sourceMessages,
			compactedMessages: [msg("c1", "user", "[summary]")],
		});
		// The canonical prefix was edited after the compaction was written.
		const edited = [
			msg("u1", "user", "EDITED"),
			msg("a1", "assistant", "answer"),
			msg("u2", "user", "later"),
		];

		const outcome = computeForkContext({ messages: edited, compactionState });

		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.reason).toBe("projection-failed");
	});

	it("treats a fresh (empty) parent context as a legal empty fork", () => {
		const outcome = computeForkContext({ messages: [] });
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.seedMessages).toEqual([]);
	});

	it("preserves multimodal message content in the clone", () => {
		const multimodal = {
			id: "u1",
			role: "user",
			content: [
				{ type: "text", text: "describe this" },
				{
					type: "image",
					source: { type: "base64", media_type: "image/png", data: "aGk=" },
				},
			],
		} as unknown as MessageWithMetadata;

		const outcome = computeForkContext({ messages: [multimodal] });

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.seedMessages[0]).toEqual(multimodal);
		expect(outcome.seedMessages[0]).not.toBe(multimodal);
	});

	it("drops the trailing in-flight tool_use (parent mid-spawn, §8)", () => {
		const messages = [
			msg("u1", "user", "initial task"),
			{
				id: "a1",
				role: "assistant",
				content: [
					{ type: "text", text: "spawning a worker" },
					{
						type: "tool_use",
						id: "toolu_spawn",
						name: "spawn_agent",
						input: { systemPrompt: "x", task: "y" },
					},
				],
			} as unknown as MessageWithMetadata,
		];

		const outcome = computeForkContext({ messages });

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		// The pending tool_use (whose tool_result can only exist AFTER this
		// very spawn returns) is excluded — providers would reject it.
		expect(outcome.seedMessages.map((m) => m.id)).toEqual(["u1"]);
	});

	it("keeps a completed tool interaction (tool_use paired with tool_result)", () => {
		const messages = [
			msg("u1", "user", "read the file"),
			{
				id: "a1",
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "toolu_read",
						name: "read_files",
						input: {},
					},
				],
			} as unknown as MessageWithMetadata,
			{
				id: "u2",
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_read",
						content: "file body",
					},
				],
			} as unknown as MessageWithMetadata,
		];

		const outcome = computeForkContext({ messages });

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.seedMessages.map((m) => m.id)).toEqual(["u1", "a1", "u2"]);
	});

	it("projects a second compaction over an already-compacted transcript", () => {
		// The current source already begins with the first summary; a second
		// state was written over that transcript (multiple compactions, §8).
		const firstRound = [
			msg("c1", "user", "[first summary]"),
			msg("u3", "user", "new detail"),
			msg("a3", "assistant", "new answer"),
		];
		const secondState = createSessionCompactionState({
			sourceMessages: firstRound,
			compactedMessages: [msg("c2", "user", "[second summary]")],
		});
		const live = [...firstRound, msg("u4", "user", "after second compaction")];

		const outcome = computeForkContext({
			messages: live,
			compactionState: secondState,
		});

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.projection).toBe("applied");
		expect(outcome.seedMessages.map((m) => m.id)).toEqual(["c2", "u4"]);
	});
});
