/**
 * Kline thematic store: durable, append-oriented topic files plus the active
 * context, backed by a write-ahead journal for crash recovery.
 *
 * Design notes (docs/kline/architecture.md §2.4, §2.7):
 * - `context/state.json` is the machine-readable source of truth; the markdown
 *   surfaces (`topics/*.md`, `index.md`, `active-context.md`) are rendered
 *   from it for humans and for `read_files` retrieval.
 * - Every mutation batch is journaled BEFORE state/markdown are written. A
 *   crash between journal and file write is repaired on next open by
 *   idempotent replay (deterministic entry ids); the journal rotates after a
 *   clean commit.
 * - An advisory lock serializes writers; a busy store makes compaction
 *   decline (→ basic fallback) instead of corrupting state.
 */

import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../../../session/stores/atomic-file";
import type {
	KlineApplyResult,
	KlineBindingDecision,
	KlineEntry,
	KlineExtraction,
	KlineMetricsRecord,
} from "./types";

const STATE_FILE = "state.json";
const JOURNAL_FILE = "journal.jsonl";
const LOCK_FILE = ".lock";
const TOPICS_DIR = "topics";
const INDEX_FILE = "index.md";
const ACTIVE_CONTEXT_FILE = "active-context.md";
const METRICS_FILE = "metrics.jsonl";

/**
 * Structural caps against prompt/store fragmentation. These are safety
 * boundaries, not information limits: every capped text carries an explicit
 * marker (never a silent cut), and the full information stays recoverable
 * through the entry's source references and the archived original spans.
 */
export const KLINE_LIMITS = {
	maxTopics: 64,
	maxNewTopicsPerCompaction: 8,
	maxEntriesPerTopicPerCompaction: 12,
	maxActiveContextChars: 8_000,
	// Persisted knowledge entries are not active context — they are only read
	// on demand during retrieval — so this bound is generous and never a
	// summary budget (subagent findings must survive consolidation uncut).
	maxEntryTextChars: 16_000,
	recentEntriesPerTopic: 3,
} as const;

const LOCK_STALE_MS = 60_000;

export class KlineStoreBusyError extends Error {
	constructor(lockPath: string) {
		super(`kline store is locked by another writer: ${lockPath}`);
		this.name = "KlineStoreBusyError";
	}
}

interface KlineTopicState {
	slug: string;
	overview: string;
	createdAt: string;
	updatedAt: string;
	entries: KlineEntry[];
}

interface KlineState {
	v: 1;
	topics: Record<string, KlineTopicState>;
	decisions: KlineBindingDecision[];
}

interface KlineJournalBatch {
	v: 1;
	ts: string;
	spanId: string;
	agentId: string;
	/** Entries keyed by topic slug, in write order. */
	topics: Record<string, { overview?: string; entries: KlineEntry[] }>;
	decisions: KlineBindingDecision[];
	activeContext?: string;
}

interface LockPayload {
	pid: number;
	ts: string;
}

function slugify(raw: string): string {
	const slug = raw
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return slug || "untitled";
}

function clampText(text: string, max: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= max) {
		return trimmed;
	}
	// Never cut silently: the marker tells the model (and humans) that content
	// was condensed here and where the full text lives.
	const marker = ` …[condensed at store limit; full text recoverable via this entry's source references and archived originals]`;
	return `${trimmed.slice(0, Math.max(0, max - marker.length))}${marker}`;
}

export class KlineThematicStore {
	constructor(
		private readonly rootDir: string,
		private readonly validateRefs: (refs: readonly string[]) => Promise<Set<string>>,
	) {}

	private get contextDir(): string {
		return join(this.rootDir, "context");
	}

	private get topicsDir(): string {
		return join(this.contextDir, TOPICS_DIR);
	}

	private get statePath(): string {
		return join(this.contextDir, STATE_FILE);
	}

	private get journalPath(): string {
		return join(this.contextDir, JOURNAL_FILE);
	}

	private get lockPath(): string {
		return join(this.contextDir, LOCK_FILE);
	}

	private get activeContextPath(): string {
		return join(this.contextDir, ACTIVE_CONTEXT_FILE);
	}

	private get indexPath(): string {
		return join(this.contextDir, INDEX_FILE);
	}

	private get metricsPath(): string {
		return join(this.rootDir, METRICS_FILE);
	}

	private loadStateFromDisk(): KlineState {
		const path = this.statePath;
		if (existsSync(path)) {
			try {
				const parsed = JSON.parse(readFileSync(path, "utf8")) as
					| KlineState
					| undefined;
				if (parsed?.v === 1 && parsed.topics && Array.isArray(parsed.decisions)) {
					return parsed;
				}
			} catch {
				// Corrupt state: fall through to recovery/rebuild below.
			}
		}
		return { v: 1, topics: {}, decisions: [] };
	}

	// ---- journal ------------------------------------------------------------

	private readJournalBatches(): KlineJournalBatch[] {
		const path = this.journalPath;
		if (!existsSync(path)) {
			return [];
		}
		try {
			const content = readFileSync(path, "utf8");
			return content
				.split("\n")
				.filter((line) => line.trim().length > 0)
				.map((line) => {
					try {
						const parsed = JSON.parse(line) as KlineJournalBatch | undefined;
						return parsed?.v === 1 ? parsed : undefined;
					} catch {
						return undefined;
					}
				})
				.filter((batch): batch is KlineJournalBatch => batch !== undefined);
		} catch {
			return [];
		}
	}

	/** Apply one journaled batch to in-memory state. Idempotent via entry ids. */
	private applyBatchToState(state: KlineState, batch: KlineJournalBatch): void {
		for (const [slug, update] of Object.entries(batch.topics)) {
			const now = batch.ts;
			let topic = state.topics[slug];
			if (!topic) {
				topic = {
					slug,
					overview: update.overview ?? "",
					createdAt: now,
					updatedAt: now,
					entries: [],
				};
				state.topics[slug] = topic;
			}
			if (update.overview !== undefined) {
				topic.overview = update.overview;
			}
			topic.updatedAt = now;
			const known = new Set(topic.entries.map((entry) => entry.id));
			for (const entry of update.entries) {
				if (!known.has(entry.id)) {
					topic.entries.push(entry);
					known.add(entry.id);
				}
			}
		}
		const knownDecisions = new Set(state.decisions.map((d) => d.text));
		for (const decision of batch.decisions) {
			if (!knownDecisions.has(decision.text)) {
				state.decisions.push(decision);
				knownDecisions.add(decision.text);
			}
		}
	}

	/**
	 * Load state, replaying any un-rotated journal batches first (crash
	 * recovery), then persist the recovered state and rotate the journal.
	 */
	private async recoverAndLoadState(): Promise<KlineState> {
		const state = this.loadStateFromDisk();
		const batches = this.readJournalBatches();
		if (batches.length > 0) {
			for (const batch of batches) {
				this.applyBatchToState(state, batch);
			}
			await mkdir(this.contextDir, { recursive: true });
			await this.writeStateFiles(state, batches[batches.length - 1]);
			await this.rotateJournal();
		}
		return state;
	}

	private async writeStateFiles(
		state: KlineState,
		lastBatch: KlineJournalBatch | undefined,
	): Promise<void> {
		await mkdir(this.contextDir, { recursive: true });
		await mkdir(this.topicsDir, { recursive: true });
		await writeFileAtomic(this.statePath, `${JSON.stringify(state, null, 2)}\n`);
		const touched = new Set<string>(Object.keys(state.topics));
		if (lastBatch) {
			for (const slug of Object.keys(lastBatch.topics)) {
				touched.add(slug);
			}
		}
		for (const slug of touched) {
			const topic = state.topics[slug];
			if (topic) {
				await writeFileAtomic(
					join(this.topicsDir, `${slug}.md`),
					this.renderTopic(topic),
				);
			}
		}
		await writeFileAtomic(this.indexPath, this.renderIndex(state));
		if (lastBatch?.activeContext !== undefined) {
			await writeFileAtomic(
				this.activeContextPath,
				this.renderActiveContext(state, lastBatch.activeContext),
			);
		}
	}

	private async rotateJournal(): Promise<void> {
		await rm(this.journalPath, { force: true });
	}

	// ---- locking --------------------------------------------------------------

	private async acquireLock(): Promise<() => Promise<void>> {
		await mkdir(this.contextDir, { recursive: true });
		if (existsSync(this.lockPath)) {
			try {
				const lock = JSON.parse(
					readFileSync(this.lockPath, "utf8"),
				) as LockPayload;
				const age = Date.now() - new Date(lock.ts).getTime();
				if (age < LOCK_STALE_MS) {
					throw new KlineStoreBusyError(this.lockPath);
				}
			} catch (error) {
				if (error instanceof KlineStoreBusyError) {
					throw error;
				}
				// Unparseable lock → treat as stale and steal it.
			}
		}
		const payload: LockPayload = { pid: process.pid, ts: new Date().toISOString() };
		const tempPath = `${this.lockPath}.tmp`;
		await writeFile(tempPath, JSON.stringify(payload), "utf8");
		await rename(tempPath, this.lockPath);
		return async () => {
			await rm(this.lockPath, { force: true });
		};
	}

	// ---- rendering -----------------------------------------------------------

	private renderEntry(entry: KlineEntry): string {
		const lines = [
			`### [${entry.id}] ${entry.kind} verified=${entry.verified}`,
			entry.text,
			`Supersedes: ${entry.supersedes.length > 0 ? entry.supersedes.join(", ") : "(none)"}`,
			"Sources:",
		];
		if (entry.sources.length === 0) {
			lines.push("- (none)");
		} else {
			for (const source of entry.sources) {
				lines.push(`- ${source}`);
			}
		}
		return lines.join("\n");
	}

	private renderTopic(topic: KlineTopicState): string {
		const header = [
			`# ${topic.slug}`,
			"",
			`- created: ${topic.createdAt}`,
			`- updated: ${topic.updatedAt}`,
			`- entries: ${topic.entries.length}`,
			"",
			"## Overview",
			topic.overview || "(no overview)",
			"",
			"## Entries",
			"",
		];
		if (topic.entries.length === 0) {
			header.push("(no entries yet)");
		} else {
			for (const entry of topic.entries) {
				header.push(this.renderEntry(entry));
				header.push("");
			}
		}
		return `${header.join("\n")}\n`;
	}

	private renderIndex(state: KlineState): string {
		const slugs = Object.keys(state.topics).sort();
		const lines = [
			"# Kline Topic Index",
			"",
			"| topic | overview | entries | updated |",
			"| --- | --- | --- | --- |",
		];
		for (const slug of slugs) {
			const topic = state.topics[slug];
			const overview = topic.overview.replace(/\|/g, "\\|") || "-";
			lines.push(
				`| ${slug} | ${overview} | ${topic.entries.length} | ${topic.updatedAt} |`,
			);
		}
		if (slugs.length === 0) {
			lines.push("| (no topics yet) | - | 0 | - |");
		}
		return `${lines.join("\n")}\n`;
	}

	private renderActiveContext(state: KlineState, activeContext: string): string {
		const lines = ["# Active Context", "", activeContext.trim(), ""];
		if (state.decisions.length > 0) {
			lines.push("## Binding Decisions", "");
			for (const decision of state.decisions) {
				lines.push(
					`- [${decision.verified ? "x" : " "}] ${decision.text}${decision.verified ? "" : " (unverified)"}`,
				);
				for (const source of decision.sources) {
					lines.push(`  - ${source}`);
				}
			}
			lines.push("");
		}
		return `${lines.join("\n")}\n`;
	}

	/** Compact index text used in prompts and in the compaction summary. */
	private renderTopicIndexText(state: KlineState): string {
		const slugs = Object.keys(state.topics).sort();
		if (slugs.length === 0) {
			return "(no topics recorded yet)";
		}
		return slugs
			.map((slug) => {
				const topic = state.topics[slug];
				return `- ${slug}: ${topic.overview || "(no overview)"} (${topic.entries.length} entries, updated ${topic.updatedAt})`;
			})
			.join("\n");
	}

	/**
	 * Validate + cap the extraction, journal it, then commit state, markdown
	 * surfaces. Throws `KlineStoreBusyError` when another writer holds the
	 * lock; any error leaves previously committed state untouched.
	 */
	async applyExtraction(input: {
		sessionId: string;
		agentId: string;
		spanId: string;
		extraction: KlineExtraction;
	}): Promise<KlineApplyResult & { topicIndex: string }> {
		const release = await this.acquireLock();
		try {
			const state = await this.recoverAndLoadState();
			const warnings: string[] = [];
			const createdTopics: string[] = [];
			const updatedTopics: string[] = [];
			let entriesWritten = 0;

			// Validate all refs in one pass against the span registry.
			const allRefs = new Set<string>();
			for (const update of input.extraction.topicUpdates ?? []) {
				for (const entry of update.entries ?? []) {
					for (const ref of entry.sources ?? []) {
						allRefs.add(ref);
					}
				}
			}
			for (const decision of input.extraction.bindingDecisions ?? []) {
				for (const ref of decision.sources ?? []) {
					allRefs.add(ref);
				}
			}
			const validRefs = await this.validateRefs([...allRefs]);

			const normalizeEntry = (entry: KlineEntry, index: number): KlineEntry => {
				const sources = (entry.sources ?? []).filter((ref) => validRefs.has(ref));
				const hasValidSource = sources.length > 0;
				return {
					id: `${input.spanId}:${index + 1}`,
					kind: entry.kind,
					verified: entry.verified === true && hasValidSource,
					text: clampText(entry.text ?? "", KLINE_LIMITS.maxEntryTextChars),
					sources,
					supersedes: Array.isArray(entry.supersedes) ? entry.supersedes : [],
				};
			};

			// Enforce caps before journaling.
			const existingSlugs = new Set(Object.keys(state.topics));
			const batch: KlineJournalBatch = {
				v: 1,
				ts: new Date().toISOString(),
				spanId: input.spanId,
				agentId: input.agentId,
				topics: {},
				decisions: [],
			};
			let newTopicCount = 0;
			for (const update of input.extraction.topicUpdates ?? []) {
				const slug = slugify(update.topic ?? "");
				if (!slug || slug === "untitled") {
					warnings.push(
						`dropped topic update with unusable name: ${String(update.topic)}`,
					);
					continue;
				}
				if (!existingSlugs.has(slug)) {
					newTopicCount += 1;
					if (newTopicCount > KLINE_LIMITS.maxNewTopicsPerCompaction) {
						warnings.push(
							`dropped new topic '${slug}': max ${KLINE_LIMITS.maxNewTopicsPerCompaction} new topics per compaction`,
						);
						continue;
					}
					if (Object.keys(state.topics).length >= KLINE_LIMITS.maxTopics) {
						warnings.push(
							`dropped new topic '${slug}': max ${KLINE_LIMITS.maxTopics} topics reached`,
						);
						continue;
					}
				}
				const requested = update.entries ?? [];
				const cappedEntries = requested
					.slice(0, KLINE_LIMITS.maxEntriesPerTopicPerCompaction)
					.map(normalizeEntry);
				if (requested.length > cappedEntries.length) {
					warnings.push(
						`topic '${slug}': dropped ${requested.length - cappedEntries.length} entries over the per-compaction cap`,
					);
				}
				if (cappedEntries.length === 0 && update.overview === undefined) {
					continue;
				}
				batch.topics[slug] = {
					...(update.overview !== undefined
						? { overview: clampText(update.overview, 200) }
						: {}),
					entries: cappedEntries,
				};
				entriesWritten += cappedEntries.length;
				if (existingSlugs.has(slug)) {
					updatedTopics.push(slug);
				} else {
					createdTopics.push(slug);
				}
			}

			const seenDecisions = new Set<string>();
			for (const decision of input.extraction.bindingDecisions ?? []) {
				const text = clampText(
					decision.text ?? "",
					KLINE_LIMITS.maxEntryTextChars,
				);
				if (!text || seenDecisions.has(text)) {
					continue;
				}
				seenDecisions.add(text);
				const sources = (decision.sources ?? []).filter((ref) =>
					validRefs.has(ref),
				);
				batch.decisions.push({
					text,
					verified: decision.verified === true && sources.length > 0,
					sources,
				});
			}

			const activeContext = clampText(
				input.extraction.activeContext ?? "",
				KLINE_LIMITS.maxActiveContextChars,
			);
			if (activeContext) {
				batch.activeContext = activeContext;
			}

			// Write-ahead journal, then commit, then rotate.
			await mkdir(this.contextDir, { recursive: true });
			await writeFile(this.journalPath, `${JSON.stringify(batch)}\n`, "utf8");
			this.applyBatchToState(state, batch);
			await this.writeStateFiles(state, batch);
			await this.rotateJournal();

			return {
				createdTopics,
				updatedTopics,
				entriesWritten,
				warnings,
				topicIndex: this.renderTopicIndexText(state),
			};
		} finally {
			await release();
		}
	}

	/** Rendered topic index (topic: overview (N entries, updated ...)). */
	async readTopicIndex(): Promise<string> {
		const state = await this.recoverAndLoadState();
		return this.renderTopicIndexText(state);
	}

	/**
	 * Deterministic binding decisions (verified first). Used by context
	 * preparation so mandatory constraints never depend on semantic selection.
	 */
	async readBindingDecisions(): Promise<KlineBindingDecision[]> {
		const state = await this.recoverAndLoadState();
		const verified = state.decisions.filter((decision) => decision.verified);
		const unverified = state.decisions.filter(
			(decision) => !decision.verified,
		);
		return [...verified, ...unverified];
	}

	/**
	 * Recent entry headers per topic (bounded) — extraction input for
	 * contradiction/supersede detection.
	 */
	async readRecentEntries(maxEntriesPerTopic: number): Promise<string> {
		const state = await this.recoverAndLoadState();
		const slugs = Object.keys(state.topics).sort();
		if (slugs.length === 0) {
			return "(no entries recorded yet)";
		}
		const blocks: string[] = [];
		for (const slug of slugs) {
			const topic = state.topics[slug];
			const recent = topic.entries.slice(-maxEntriesPerTopic);
			if (recent.length === 0) {
				continue;
			}
			const lines = recent.map(
				(entry) =>
					`  - [${entry.id}] ${entry.kind} verified=${entry.verified}: ${clampText(entry.text, 160)}`,
			);
			blocks.push(`${slug}:\n${lines.join("\n")}`);
		}
		return blocks.length > 0 ? blocks.join("\n") : "(no entries recorded yet)";
	}

	/** Previous active-context text, when a kline compaction ran before. */
	async readActiveContext(): Promise<string | undefined> {
		const path = this.activeContextPath;
		if (!existsSync(path)) {
			return undefined;
		}
		try {
			const content = await readFile(path, "utf8");
			const withoutHeading = content
				.replace(/^# Active Context\s*\n/, "")
				.trim();
			return withoutHeading.length > 0 ? withoutHeading : undefined;
		} catch {
			return undefined;
		}
	}

	/** Append one instrumentation record (JSONL, best-effort fsync via atomic write). */
	async appendMetrics(record: KlineMetricsRecord): Promise<void> {
		try {
			await mkdir(this.rootDir, { recursive: true });
			const previous = existsSync(this.metricsPath)
				? await readFile(this.metricsPath, "utf8")
				: "";
			await writeFileAtomic(
				this.metricsPath,
				`${previous}${JSON.stringify(record)}\n`,
			);
		} catch {
			// Metrics are best-effort; never fail a compaction over them.
		}
	}

	/** Exposed for tests: true when a journal batch is pending (crash window). */
	hasPendingJournal(): boolean {
		return this.readJournalBatches().length > 0;
	}
}
