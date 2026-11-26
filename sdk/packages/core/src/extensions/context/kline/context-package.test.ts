import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createKlineContextStore } from "./kline-store";
import {
	ContextPackageStore,
	findInvalidPackageReferences,
	renderContextPackageForWorker,
	type ContextPackage,
} from "./context-package";

describe("kline context package", () => {
	let rootDir: string;

	beforeEach(() => {
		rootDir = mkdtempSync(join(tmpdir(), "kline-cp-"));
	});

	afterEach(() => {
		rmSync(rootDir, { recursive: true, force: true });
	});

	function makePackage(overrides?: Partial<ContextPackage>): ContextPackage {
		return {
			taskId: "cp_test1",
			parentTaskId: "sess-1",
			objective: "Fix the capture pipeline",
			mandatory: {
				workingDirectory: "/repo",
				bindingDecisions: ["Per-NIC FIFO scheduling"],
				activeContext: undefined,
				approvalConstraints: "Permissions are inherited.",
			},
			relevantContext: [
				{
					title: "Known capture issue",
					body: "Concurrent saturation drops frames.",
					references: [],
				},
			],
			decisions: [],
			constraints: [],
			references: [],
			unresolvedQuestions: ["Which NIC is affected?"],
			preparedBy: "context-agent",
			preparedAt: new Date().toISOString(),
			delivery: "package",
			warnings: [],
			...overrides,
		};
	}

	it("persists and loads packages atomically with minted ids", async () => {
		const store = new ContextPackageStore(rootDir);
		const saved = await store.save({ ...makePackage(), taskId: undefined as never });
		expect(saved.taskId).toMatch(/^cp_/);
		const loaded = store.load(saved.taskId);
		expect(loaded?.objective).toBe("Fix the capture pipeline");
		expect(store.list()).toEqual([saved.taskId]);
		// Restart simulation: a fresh store instance reads the same package.
		const reopened = new ContextPackageStore(rootDir).load(saved.taskId);
		expect(reopened?.mandatory.bindingDecisions).toEqual([
			"Per-NIC FIFO scheduling",
		]);
	});

	it("persists failure records separately from packages", async () => {
		const store = new ContextPackageStore(rootDir);
		await store.saveFailure({
			taskId: "cpf_1",
			parentTaskId: "sess-1",
			objective: "t",
			error: "agent never saved",
			at: new Date().toISOString(),
			fellBackToSelfRetrieval: true,
		});
		expect(store.list()).toEqual([]);
		expect(store.load("cpf_1")).toBeUndefined();
	});

	it("renders mandatory facts before the context agent's sections", () => {
		const rendered = renderContextPackageForWorker(makePackage());
		const taskIndex = rendered.indexOf("# Task");
		const mandatoryIndex = rendered.indexOf("# Mandatory requirements");
		const sectionIndex = rendered.indexOf("## Known capture issue");
		expect(taskIndex).toBeGreaterThanOrEqual(0);
		expect(mandatoryIndex).toBeGreaterThan(taskIndex);
		expect(sectionIndex).toBeGreaterThan(mandatoryIndex);
		expect(rendered).toContain("Per-NIC FIFO scheduling");
		expect(rendered).toContain("Permissions are inherited.");
		expect(rendered).toContain("- Which NIC is affected?");
	});

	it("never clamps section bodies (summarize, don't truncate)", () => {
		const body = `Long analysis.\n${"detail line\n".repeat(2000)}`;
		const rendered = renderContextPackageForWorker(
			makePackage({
				relevantContext: [
					{ title: "Full analysis", body, references: [] },
				],
			}),
		);
		expect(rendered).toContain(body);
		expect(rendered).not.toContain("…[");
	});

	it("flags invalid references: unknown original refs and missing topics", async () => {
		const store = createKlineContextStore({ sessionId: "s", rootDir });
		const [record] = await store.originals.persistMessages("parent", [
			{
				id: "m1",
				role: "user",
				content: "The build fails on missing deps",
				ts: Date.now(),
			} as never,
		]);
		const bad = await findInvalidPackageReferences(
			{
				relevantContext: [
					{
						title: "evidence",
						body: "x",
						references: [record.ref],
					},
					{
						title: "bad original",
						body: "x",
						references: ["kline://original/parent/s9999#L1"],
					},
					{
						title: "bad topic",
						body: "x",
						references: ["kline://topic/does-not-exist"],
					},
				],
				decisions: [],
				constraints: [],
			},
			store,
		);
		expect(bad).toEqual([
			"kline://original/parent/s9999#L1",
			"kline://topic/does-not-exist",
		]);
	});
});
