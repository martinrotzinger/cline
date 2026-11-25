import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageWithMetadata } from "@cline/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	parseExtractionResponse,
	serializeFoldedMessages,
	KlineExtractionError,
} from "./extraction-parser";
import { KlineOriginalDataStore } from "./original-data-store";
import { KLINE_LIMITS, KlineThematicStore } from "./thematic-store";
import { KLINE_REF_PREFIX } from "./types";

let rootDir: string;

beforeEach(async () => {
	rootDir = await mkdtemp(join(tmpdir(), "kline-store-"));
});

afterEach(async () => {
	await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function userMessage(text: string, id?: string): MessageWithMetadata {
	return {
		...(id ? { id } : {}),
		role: "user",
		content: text,
	};
}

function assistantMessage(text: string): MessageWithMetadata {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
	};
}

const noopValidate = (refs: readonly string[]) => Promise.resolve(new Set(refs));

describe("KlineOriginalDataStore", () => {
	it("persists messages as a span and mints per-line references", async () => {
		const store = new KlineOriginalDataStore(rootDir);
		const records = await store.persistMessages("lead", [
			userMessage("first"),
			assistantMessage("second"),
		]);

		expect(records).toHaveLength(2);
		expect(records[0]?.ref).toMatch(/^kline:\/\/original\/lead\/s0001_\d+#L1$/);
		expect(records[1]?.ref).toMatch(/#L2$/);
		const spanFile = records[0]?.absolutePath ?? "";
		expect(existsSync(spanFile)).toBe(true);
		const content = await readFile(spanFile, "utf8");
		expect(content.split("\n").filter(Boolean)).toHaveLength(2);
		expect(JSON.parse(content.split("\n")[0] ?? "{}")).toMatchObject({
			line: 1,
			role: "user",
		});
	});

	it("validates refs against the span registry", async () => {
		const store = new KlineOriginalDataStore(rootDir);
		const records = await store.persistMessages("lead", [userMessage("a")]);
		const valid = records[0]?.ref ?? "";
		const good = await store.validateRefs([
			valid,
			`${KLINE_REF_PREFIX}lead/s0001_1#L9`,
			"kline://original/ghost/s9999_1#L1",
			"not-a-ref",
		]);
		expect(good.has(valid)).toBe(true);
		expect(good.size).toBe(1);
	});

	it("survives restarts (index reload) and keeps multi-span ordering", async () => {
		const first = new KlineOriginalDataStore(rootDir);
		const firstRecords = await first.persistMessages("lead", [
			userMessage("span one"),
		]);
		const secondRecords = await first.persistMessages("lead", [
			userMessage("span two a"),
			userMessage("span two b"),
		]);

		// A fresh instance simulates a process restart.
		const restarted = new KlineOriginalDataStore(rootDir);
		const allRefs = [...firstRecords, ...secondRecords].map((r) => r.ref);
		const valid = await restarted.validateRefs(allRefs);
		expect(valid.size).toBe(3);

		const resolved = await restarted.resolveRef(secondRecords[1]?.ref ?? "");
		expect(resolved?.line).toBe(2);
		const record = await restarted.readRecord(secondRecords[1]?.ref ?? "");
		expect(record?.message).toMatchObject({ role: "user" });
		expect(record?.message.content).toContain("span two b");
	});

	it("refuses out-of-range and malformed refs on resolve", async () => {
		const store = new KlineOriginalDataStore(rootDir);
		const records = await store.persistMessages("lead", [userMessage("a")]);
		const spanId = records[0]?.spanId ?? "";
		expect(
			await store.resolveRef(`${KLINE_REF_PREFIX}lead/${spanId}#L5`),
		).toBeUndefined();
		expect(
			await store.resolveRef(`${KLINE_REF_PREFIX}lead/${spanId}`),
		).toBeUndefined();
		expect(await store.resolveRef("file:///etc/passwd")).toBeUndefined();
	});
});

describe("KlineThematicStore.applyExtraction", () => {
	it("creates topics, enforces verified=true only with valid refs, and renders files", async () => {
		const originals = new KlineOriginalDataStore(rootDir);
		const records = await originals.persistMessages("lead", [
			userMessage("decide the scheduler"),
		]);
		const goodRef = records[0]?.ref ?? "";
		const thematic = new KlineThematicStore(rootDir, (refs) =>
			originals.validateRefs(refs),
		);

		const result = await thematic.applyExtraction({
			sessionId: "sess",
			agentId: "lead",
			spanId: "s0001_test",
			extraction: {
				activeContext: "Goal: ship scheduler.",
				bindingDecisions: [
					{
						text: "Use per-NIC FIFO.",
						verified: true,
						sources: [goodRef, "kline://original/lead/bogus#L99"],
					},
					{ text: "Guess work.", verified: true, sources: [] },
				],
				topicUpdates: [
					{
						topic: "Bandwidth Scheduler",
						overview: "Scheduling for camera captures.",
						entries: [
							{
								id: "",
								kind: "decision",
								verified: true,
								text: "Adopt per-NIC FIFO.",
								sources: [goodRef],
								supersedes: [],
							},
							{
								id: "",
								kind: "finding",
								verified: true,
								text: "Bogus source downgrade.",
								sources: ["kline://original/lead/bogus#L1"],
								supersedes: [],
							},
						],
					},
				],
				warnings: [],
			},
		});

		expect(result.createdTopics).toEqual(["bandwidth-scheduler"]);
		expect(result.entriesWritten).toBe(2);
		// verified=true survives only with >=1 valid ref.
		const state = JSON.parse(
			await readFile(join(rootDir, "context/state.json"), "utf8"),
		);
		const entries = state.topics["bandwidth-scheduler"].entries;
		expect(entries[0]).toMatchObject({ verified: true });
		expect(entries[1]).toMatchObject({ verified: false });
		expect(state.decisions[0]).toMatchObject({ verified: true });
		expect(state.decisions[1]).toMatchObject({ verified: false });

		const topicMd = await readFile(
			join(rootDir, "context/topics/bandwidth-scheduler.md"),
			"utf8",
		);
		expect(topicMd).toContain("verified=true");
		expect(topicMd).toContain(goodRef);
		expect(await readFile(join(rootDir, "context/index.md"), "utf8")).toContain(
			"bandwidth-scheduler",
		);
		const activeContext = await readFile(
			join(rootDir, "context/active-context.md"),
			"utf8",
		);
		expect(activeContext).toContain("Goal: ship scheduler.");
		expect(activeContext).toContain("- [x] Use per-NIC FIFO.");
		expect(activeContext).toContain("- [ ] Guess work. (unverified)");
	});

	it("is idempotent on replayed entry ids and appends instead of overwriting", async () => {
		const thematic = new KlineThematicStore(rootDir, noopValidate);
		const extraction = {
			activeContext: "ctx",
			bindingDecisions: [],
			topicUpdates: [
				{
					topic: "topic-a",
					entries: [
						{
							id: "",
							kind: "finding" as const,
							verified: false,
							text: "one",
							sources: [],
							supersedes: [],
						},
					],
				},
			],
			warnings: [],
		};
		await thematic.applyExtraction({
			sessionId: "s",
			agentId: "lead",
			spanId: "s1",
			extraction,
		});
		await thematic.applyExtraction({
			sessionId: "s",
			agentId: "lead",
			spanId: "s1",
			extraction,
		});
		const state = JSON.parse(
			await readFile(join(rootDir, "context/state.json"), "utf8"),
		);
		expect(state.topics["topic-a"].entries).toHaveLength(1);
		expect(state.topics["topic-a"].entries[0].id).toBe("s1:1");
	});

	it("enforces caps and reports dropped entries as warnings", async () => {
		const thematic = new KlineThematicStore(rootDir, noopValidate);
		const manyEntries = Array.from({ length: 20 }, (_, i) => ({
			id: "",
			kind: "finding" as const,
			verified: false,
			text: `entry ${i}`,
			sources: [],
			supersedes: [],
		}));
		const result = await thematic.applyExtraction({
			sessionId: "s",
			agentId: "lead",
			spanId: "s1",
			extraction: {
				activeContext: "ctx",
				bindingDecisions: [],
				topicUpdates: [
					{ topic: "cap-a", entries: manyEntries },
					...Array.from({ length: 10 }, (_, i) => ({
						topic: `new-topic-${i}`,
						overview: `overview ${i}`,
						entries: [],
					})),
				],
				warnings: [],
			},
		});
		expect(result.entriesWritten).toBe(
			KLINE_LIMITS.maxEntriesPerTopicPerCompaction,
		);
		expect(result.createdTopics).toHaveLength(
			KLINE_LIMITS.maxNewTopicsPerCompaction,
		);
		expect(result.warnings.length).toBeGreaterThanOrEqual(2);
	});

	it("throws KlineStoreBusyError while locked and steals stale locks", async () => {
		const thematic = new KlineThematicStore(rootDir, noopValidate);
		await thematic.applyExtraction({
			sessionId: "s",
			agentId: "lead",
			spanId: "s1",
			extraction: {
				activeContext: "first",
				bindingDecisions: [],
				topicUpdates: [],
				warnings: [],
			},
		});
		// Simulate a concurrent writer by planting a fresh lock.
		await writeFile(
			join(rootDir, "context/.lock"),
			JSON.stringify({ pid: 12345, ts: new Date().toISOString() }),
		);
		await expect(
			thematic.applyExtraction({
				sessionId: "s",
				agentId: "lead",
				spanId: "s2",
				extraction: {
					activeContext: "second",
					bindingDecisions: [],
					topicUpdates: [],
					warnings: [],
				},
			}),
		).rejects.toMatchObject({ name: "KlineStoreBusyError" });

		// Stale lock (>60s) is stolen.
		const stale = new Date(Date.now() - 61_000).toISOString();
		await writeFile(
			join(rootDir, "context/.lock"),
			JSON.stringify({ pid: 12345, ts: stale }),
		);
		await expect(
			thematic.applyExtraction({
				sessionId: "s",
				agentId: "lead",
				spanId: "s3",
				extraction: {
					activeContext: "third",
					bindingDecisions: [],
					topicUpdates: [],
					warnings: [],
				},
			}),
		).resolves.toBeDefined();
	});

	it("recovers from an un-rotated journal (crash between journal and commit)", async () => {
		const thematic = new KlineThematicStore(rootDir, noopValidate);
		const batch = {
			v: 1,
			ts: "2026-11-25T10:00:00.000Z",
			spanId: "sX",
			agentId: "lead",
			topics: {
				"crash-topic": {
					overview: "From a crashed commit",
					entries: [
						{
							id: "sX:1",
							kind: "finding",
							verified: false,
							text: "recovered entry",
							sources: [],
							supersedes: [],
						},
					],
				},
			},
			decisions: [],
			activeContext: "recovered context",
		};
		// Simulate a crash between journal append and state commit: the
		// journal exists but state.json was never written for this batch.
		await mkdir(join(rootDir, "context"), { recursive: true });
		await writeFile(
			join(rootDir, "context/journal.jsonl"),
			`${JSON.stringify(batch)}\n`,
		);

		const index = await thematic.readTopicIndex();
		expect(index).toContain("crash-topic");
		expect(thematic.hasPendingJournal()).toBe(false);
		// Journal rotated and state persisted.
		expect(existsSync(join(rootDir, "context/journal.jsonl"))).toBe(false);
		const activeContext = await thematic.readActiveContext();
		expect(activeContext).toContain("recovered context");
	});
});

describe("extraction parser", () => {
	it("parses a valid JSON response and normalizes fields", () => {
		const extraction = parseExtractionResponse(
			JSON.stringify({
				activeContext: " Working on k. ",
				bindingDecisions: [
					{ text: "D1", verified: true, sources: [`${KLINE_REF_PREFIX}a/b#L1`] },
				],
				topicUpdates: [
					{
						topic: "Topic A",
						overview: "ov",
						entries: [
							{
								kind: "issue",
								verified: true,
								text: "e1",
								sources: [`${KLINE_REF_PREFIX}a/b#L1`],
								supersedes: ["s0:1"],
							},
						],
					},
				],
			}),
		);
		expect(extraction.activeContext).toBe("Working on k.");
		expect(extraction.bindingDecisions[0]?.verified).toBe(true);
		expect(extraction.topicUpdates[0]?.topic).toBe("Topic A");
		expect(extraction.topicUpdates[0]?.entries[0]?.kind).toBe("issue");
		expect(extraction.warnings).toHaveLength(0);
	});

	it("parses fenced JSON and downgrades unknown kinds", () => {
		const extraction = parseExtractionResponse(
			"Here you go:\n```json\n" +
				JSON.stringify({
					activeContext: "ctx",
					bindingDecisions: "not-an-array",
					topicUpdates: [
						{
							topic: "t",
							entries: [
								{ kind: "banana", text: "weird" },
								{ text: "" },
							],
						},
					],
				}) +
				"\n```\nDone.",
		);
		expect(extraction.bindingDecisions).toHaveLength(0);
		expect(extraction.topicUpdates[0]?.entries).toHaveLength(1);
		expect(extraction.topicUpdates[0]?.entries[0]?.kind).toBe("finding");
		expect(extraction.warnings.length).toBeGreaterThanOrEqual(2);
	});

	it("throws on responses without parseable JSON", () => {
		expect(() => parseExtractionResponse("no json here")).toThrow(
			KlineExtractionError,
		);
	});

	it("serializes folded messages with per-message refs", async () => {
		const store = new KlineOriginalDataStore(rootDir);
		const messages = [userMessage("hello"), assistantMessage("world")];
		const records = await store.persistMessages("lead", messages);
		const serialized = serializeFoldedMessages(messages, records);
		expect(serialized).toContain(`REF: ${records[0]?.ref}`);
		expect(serialized).toContain("ROLE: user");
		expect(serialized).toContain("hello");
	});
});
