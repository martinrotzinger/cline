/**
 * Kline context package (M3.1): the persistent, structured handoff artifact a
 * dedicated context agent produces for one delegated task (variant B).
 *
 * Design notes:
 * - The package is written by the runtime (`save_context_package` tool), not
 *   by the model's free-form output; `kline://` references inside it are
 *   validated against the session's kline store before it is persisted.
 * - No artificial token/char limits: sections carry the full text the context
 *   agent selected; anything larger than a file-write boundary is kept
 *   complete (storage is cheap, information loss is not reversible).
 * - Deterministic mandatory facts (objective, working directory, binding
 *   decisions, approval rules) are added by the runtime and can never be
 *   dropped by the context agent.
 * - Stored under `{klineRootDir}/context-packages/{id}.json` (atomic write),
 *   so packages survive restarts and stay inspectable in the UI.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../../../session/stores/atomic-file";
import type { KlineContextStore } from "./types";
import { KLINE_REF_PREFIX } from "./types";

export interface ContextPackageSection {
	/** Short section title, e.g. "Known build issues". */
	title: string;
	/** Complete selected content — never mechanically clamped. */
	body: string;
	/**
	 * `kline://` references backing this section (evidence trail). Validated
	 * at persistence time; invalid references are rejected, not dropped.
	 */
	references: string[];
}

export interface ContextPackage {
	/** Package id (`cp_...`), minted by the store. */
	taskId: string;
	/** Root session id the delegation belongs to. */
	parentTaskId: string;
	/** The delegated objective, verbatim from the parent's spawn call. */
	objective: string;
	/** Deterministically provided facts (objective/cwd/decisions/approvals). */
	mandatory: {
		workingDirectory?: string;
		/** Binding decisions from the thematic store, verbatim. */
		bindingDecisions: string[];
		/** Active-context snapshot (goal/state) at preparation time. */
		activeContext?: string;
		/** Deterministic approval/permission constraints text. */
		approvalConstraints?: string;
	};
	relevantContext: ContextPackageSection[];
	decisions: ContextPackageSection[];
	constraints: ContextPackageSection[];
	/** All validated references collected from the sections. */
	references: string[];
	/** Unresolved aspects the context agent flagged. */
	unresolvedQuestions: string[];
	/** Provenance. */
	preparedBy: "context-agent";
	/** Subagent id of the context agent that produced this package (M3.2 observability). */
	preparedByAgentId?: string;
	preparedAt: string;
	/** Context agent conversation id (observability: its own tab/trace). */
	conversationId?: string;
	/** How the worker will receive context. */
	delivery: "package" | "self-retrieval";
	warnings: string[];
}

export interface ContextPackageFailureRecord {
	taskId: string;
	parentTaskId: string;
	objective: string;
	error: string;
	at: string;
	conversationId?: string;
	/** True when the run fell back to variant C (worker self-retrieval). */
	fellBackToSelfRetrieval: boolean;
}

const PACKAGES_DIR = "context-packages";

function sanitizeToken(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

export class ContextPackageStore {
	constructor(private readonly rootDir: string) {}

	private get packagesDir(): string {
		return join(this.rootDir, PACKAGES_DIR);
	}

	/**
	 * Persist a package atomically and stamp it with a minted id. Returns the
	 * stored package (with `taskId`).
	 */
	async save(
		pkg: Omit<ContextPackage, "taskId"> & { taskId?: string },
	): Promise<ContextPackage> {
		await mkdir(this.packagesDir, { recursive: true });
		const taskId =
			pkg.taskId ??
			`cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
		const stored: ContextPackage = { ...pkg, taskId };
		const path = join(this.packagesDir, `${sanitizeToken(taskId)}.json`);
		await writeFileAtomic(path, `${JSON.stringify(stored, null, 2)}\n`);
		return stored;
	}

	async saveFailure(record: ContextPackageFailureRecord): Promise<void> {
		await mkdir(this.packagesDir, { recursive: true });
		const path = join(
			this.packagesDir,
			`${sanitizeToken(record.taskId)}.failed.json`,
		);
		await writeFileAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
	}

	load(taskId: string): ContextPackage | undefined {
		const path = join(this.packagesDir, `${sanitizeToken(taskId)}.json`);
		if (!existsSync(path)) {
			return undefined;
		}
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as
				| ContextPackage
				| undefined;
			return parsed?.taskId === taskId ? parsed : undefined;
		} catch {
			return undefined;
		}
	}

	/** Package ids, oldest first (id sort). */
	list(): string[] {
		const dir = this.packagesDir;
		if (!existsSync(dir)) {
			return [];
		}
		return readdirSync(dir)
			.filter((name) => name.endsWith(".json") && !name.endsWith(".failed.json"))
			.map((name) => name.slice(0, -".json".length))
			.sort();
	}

	/** All stored packages, oldest first. Read failures are skipped. */
	listAll(): ContextPackage[] {
		return this.list()
			.map((taskId) => this.load(taskId))
			.filter((pkg): pkg is ContextPackage => pkg !== undefined);
	}
}

/**
 * Validate every `kline://` reference in the package against the store:
 * original refs must exist in the span registry, topic refs must map to an
 * existing topic file. Returns the sorted list of invalid references.
 */
export async function findInvalidPackageReferences(
	pkg: Pick<
		ContextPackage,
		"relevantContext" | "decisions" | "constraints"
	>,
	store: Pick<KlineContextStore, "originals" | "rootDir">,
): Promise<string[]> {
	const refs = collectPackageReferences(pkg);
	const invalid: string[] = [];
	const originalRefs = refs.filter((ref) => ref.startsWith(KLINE_REF_PREFIX));
	const topicRefs = refs.filter((ref) => ref.startsWith("kline://topic/"));
	const topicSlugPattern = /^[a-z0-9][a-z0-9/-]*$/;
	if (originalRefs.length > 0) {
		const valid = await store.originals.validateRefs(originalRefs);
		for (const ref of originalRefs) {
			if (!valid.has(ref)) {
				invalid.push(ref);
			}
		}
	}
	for (const ref of topicRefs) {
		const slug = ref.slice("kline://topic/".length);
		if (
			!topicSlugPattern.test(slug) ||
			!existsSync(join(store.rootDir, "context", "topics", `${slug}.md`))
		) {
			invalid.push(ref);
		}
	}
	return invalid;
}

export function collectPackageReferences(
	pkg: Pick<ContextPackage, "relevantContext" | "decisions" | "constraints">,
): string[] {
	const refs: string[] = [];
	for (const section of [
		...pkg.relevantContext,
		...pkg.decisions,
		...pkg.constraints,
	]) {
		refs.push(...section.references);
	}
	return [...new Set(refs)];
}

/**
 * Render the package into the worker's initial task message. Deterministic
 * blocks come first (objective, working directory, binding decisions,
 * approval rules), then the context agent's sections, then retrieval hints.
 */
export function renderContextPackageForWorker(pkg: ContextPackage): string {
	const parts: string[] = [];
	parts.push(`# Task\n${pkg.objective}`);
	const mandatory: string[] = [];
	if (pkg.mandatory.workingDirectory) {
		mandatory.push(`- Working directory: ${pkg.mandatory.workingDirectory}`);
	}
	if (pkg.mandatory.bindingDecisions.length > 0) {
		mandatory.push(
			"- Binding decisions (must be followed, from the session's thematic memory):",
		);
		for (const decision of pkg.mandatory.bindingDecisions) {
			mandatory.push(`  - ${decision}`);
		}
	}
	if (pkg.mandatory.approvalConstraints) {
		mandatory.push(`- ${pkg.mandatory.approvalConstraints}`);
	}
	if (mandatory.length > 0) {
		parts.push(`# Mandatory requirements\n${mandatory.join("\n")}`);
	}
	if (pkg.mandatory.activeContext?.trim()) {
		parts.push(
			`# Current session state\n${pkg.mandatory.activeContext.trim()}`,
		);
	}
	const renderSections = (
		heading: string,
		sections: ContextPackageSection[],
	): void => {
		if (sections.length === 0) {
			return;
		}
		const rendered = sections.map((section) => {
			const refs = section.references.length
				? `\nReferences: ${section.references.join(", ")}`
				: "";
			return `## ${section.title}\n${section.body}${refs}`;
		});
		parts.push(`# ${heading}\n${rendered.join("\n\n")}`);
	};
	renderSections("Relevant context", pkg.relevantContext);
	renderSections("Prior decisions", pkg.decisions);
	renderSections("Constraints", pkg.constraints);
	if (pkg.references.length > 0) {
		parts.push(
			`# References\nThe references above (kline://…) resolve via the read_files tool. Read them when you need the underlying details — the package is a starting point, not a boundary.`,
		);
	}
	if (pkg.unresolvedQuestions.length > 0) {
		parts.push(
			`# Open questions\n${pkg.unresolvedQuestions.map((q) => `- ${q}`).join("\n")}`,
		);
	}
	return parts.join("\n\n");
}