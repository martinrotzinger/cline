/**
 * Kline original-data store: immutable, referenceable copies of the messages a
 * compaction folds out of the active context.
 *
 * One span file per compaction (`{spanId}.jsonl`), one JSON record per line so
 * a reference (`kline://original/{agentId}/{spanId}#L{line}`) maps 1:1 to a
 * physical file line that `read_files` can load with `start_line`/`end_line`.
 * The span registry (`index.json`) is what reference validation checks against.
 *
 * Durability: writes go through `writeFileAtomic` (temp + fsync + rename).
 * Spans are written BEFORE any extraction LLM call, so a failed extraction or
 * a crashed process never loses the data the compaction dropped.
 */

import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MessageWithMetadata } from "@cline/shared";
import { writeFileAtomic } from "../../../session/stores/atomic-file";
import type {
	KlineOriginalIndex,
	KlineOriginalRecord,
	KlineSpanInfo,
} from "./types";
import { KLINE_REF_PREFIX } from "./types";

const INDEX_FILE = "index.json";
const INDEX_VERSION = 1 as const;

interface SpanLineRecord {
	line: number;
	id?: string;
	ts?: number;
	role: MessageWithMetadata["role"];
	message: MessageWithMetadata;
}

function sanitizeToken(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

/**
 * Parse a `kline://original/{agentId}/{spanId}#L{line}` reference. Exported so
 * URI resolution (read_files) and the store agree on the exact reference form.
 */
export function parseKlineOriginalRef(
	ref: string,
): { agentId: string; spanId: string; line: number } | undefined {
	if (!ref.startsWith(KLINE_REF_PREFIX)) {
		return undefined;
	}
	const match = /^kline:\/\/original\/([^/]+)\/([^/]+)#L(\d+)$/.exec(ref);
	if (!match) {
		return undefined;
	}
	const agentId = match[1];
	const spanId = match[2];
	const line = Number(match[3]);
	if (!agentId || !spanId || !Number.isInteger(line) || line < 1) {
		return undefined;
	}
	return { agentId: agentId as string, spanId: spanId as string, line };
}

export class KlineOriginalDataStore {
	private index: KlineOriginalIndex | undefined;
	private sequence = 0;

	constructor(private readonly rootDir: string) {}

	private get originalsDir(): string {
		return join(this.rootDir, "original");
	}

	private get indexPath(): string {
		return join(this.originalsDir, INDEX_FILE);
	}

	private loadIndex(): KlineOriginalIndex {
		if (this.index) {
			return this.index;
		}
		const path = this.indexPath;
		if (existsSync(path)) {
			try {
				const parsed = JSON.parse(readFileSync(path, "utf8")) as
					| KlineOriginalIndex
					| undefined;
				if (parsed?.version === INDEX_VERSION && parsed.spans) {
					this.index = parsed;
					this.sequence = Object.keys(parsed.spans).length;
					return this.index;
				}
			} catch {
				// Corrupt index: fall through and rebuild below.
			}
		}
		this.index = { version: INDEX_VERSION, spans: {} };
		return this.index;
	}

	private async saveIndex(): Promise<void> {
		const index = this.loadIndex();
		await mkdir(this.originalsDir, { recursive: true });
		const tempPath = `${this.indexPath}.tmp`;
		await writeFile(tempPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");
		await rename(tempPath, this.indexPath);
	}

	/**
	 * Persist messages as one span and mint references. Returns one record per
	 * persisted message. Order is preserved; line N of the span is message N.
	 */
	async persistMessages(
		agentId: string,
		messages: readonly MessageWithMetadata[],
	): Promise<KlineOriginalRecord[]> {
		if (messages.length === 0) {
			return [];
		}
		const index = this.loadIndex();
		this.sequence += 1;
		const createdAt = new Date().toISOString();
		const spanId = `s${String(this.sequence).padStart(4, "0")}_${Date.now()}`;
		const file = `${spanId}.jsonl`;
		const absolutePath = join(this.originalsDir, file);
		const safeAgentId = sanitizeToken(agentId);

		const lines: string[] = [];
		const records: KlineOriginalRecord[] = [];
		for (const [offset, message] of messages.entries()) {
			const line = offset + 1;
			const messageId =
				typeof message.id === "string" && message.id ? message.id : undefined;
			const ts = typeof message.ts === "number" ? message.ts : undefined;
			const lineRecord: SpanLineRecord = {
				line,
				...(messageId ? { id: messageId } : {}),
				...(ts !== undefined ? { ts } : {}),
				role: message.role,
				message,
			};
			lines.push(JSON.stringify(lineRecord));
			records.push({
				ref: `${KLINE_REF_PREFIX}${safeAgentId}/${spanId}#L${line}`,
				agentId: safeAgentId,
				spanId,
				line,
				...(messageId ? { messageId } : {}),
				role: message.role,
				...(ts !== undefined ? { ts } : {}),
				absolutePath,
			});
		}

		// Durability before anything else may proceed (extraction, compaction).
		await writeFileAtomic(absolutePath, `${lines.join("\n")}\n`);
		const spanInfo: KlineSpanInfo = {
			spanId,
			file,
			lines: lines.length,
			createdAt,
			agentId: safeAgentId,
		};
		index.spans[spanId] = spanInfo;
		await this.saveIndex();
		return records;
	}

	/**
	 * All persisted records for one agent across its spans, oldest span
	 * first (span ids are sequence-prefixed). Includes the archived message
	 * so callers can dedupe by message id without re-persisting transcripts.
	 */
	async readAgentRecords(
		agentId: string,
	): Promise<Array<KlineOriginalRecord & { message?: MessageWithMetadata }>> {
		const index = this.loadIndex();
		const safeAgentId = sanitizeToken(agentId);
		const spanIds = Object.entries(index.spans)
			.filter(([, span]) => span.agentId === safeAgentId)
			.map(([spanId]) => spanId)
			.sort();
		const records: Array<
			KlineOriginalRecord & { message?: MessageWithMetadata }
		> = [];
		for (const spanId of spanIds) {
			const spanPath = join(this.originalsDir, `${spanId}.jsonl`);
			if (!existsSync(spanPath)) {
				continue;
			}
			try {
				const raw = readFileSync(spanPath, "utf8");
				for (const [offset, line] of raw.split("\n").entries()) {
					const trimmed = line.trim();
					if (!trimmed) {
						continue;
					}
					try {
						const parsed = JSON.parse(trimmed) as SpanLineRecord;
						records.push({
							ref: `${KLINE_REF_PREFIX}${safeAgentId}/${spanId}#L${parsed.line ?? offset + 1}`,
							agentId: safeAgentId,
							spanId,
							line: parsed.line ?? offset + 1,
							...(parsed.id ? { messageId: parsed.id } : {}),
							role: parsed.role,
							...(parsed.ts !== undefined ? { ts: parsed.ts } : {}),
							absolutePath: spanPath,
							...(parsed.message ? { message: parsed.message } : {}),
						});
					} catch {
						// Corrupt line: skip.
					}
				}
			} catch {
				// Unreadable span: skip; references remain resolvable individually.
			}
		}
		return records;
	}

	/** Subset of the given references that exist in the span registry. */
	async validateRefs(refs: readonly string[]): Promise<Set<string>> {
		const index = this.loadIndex();
		const valid = new Set<string>();
		for (const ref of refs) {
			const parsed = parseKlineOriginalRef(ref);
			if (!parsed) {
				continue;
			}
			const span = index.spans[parsed.spanId];
			if (!span || parsed.line < 1 || parsed.line > span.lines) {
				continue;
			}
			valid.add(ref);
		}
		return valid;
	}

	/** Resolve a reference to an absolute path + line for retrieval. */
	async resolveRef(
		ref: string,
	): Promise<{ absolutePath: string; line: number } | undefined> {
		const parsed = parseKlineOriginalRef(ref);
		if (!parsed) {
			return undefined;
		}
		const index = this.loadIndex();
		const span = index.spans[parsed.spanId];
		if (!span || parsed.line < 1 || parsed.line > span.lines) {
			return undefined;
		}
		return {
			absolutePath: join(this.originalsDir, span.file),
			line: parsed.line,
		};
	}

	/** Read one persisted original message by reference. */
	async readRecord(
		ref: string,
	): Promise<{ message: MessageWithMetadata; line: number } | undefined> {
		const resolved = await this.resolveRef(ref);
		if (!resolved) {
			return undefined;
		}
		let content: string;
		try {
			content = await readFile(resolved.absolutePath, "utf8");
		} catch {
			return undefined;
		}
		const lineText = content.split("\n")[resolved.line - 1];
		if (!lineText) {
			return undefined;
		}
		try {
			const parsed = JSON.parse(lineText) as SpanLineRecord;
			return { message: parsed.message, line: parsed.line };
		} catch {
			return undefined;
		}
	}

	/** Best-effort removal of a corrupt span (repair helper). */
	async removeSpan(spanId: string): Promise<void> {
		const index = this.loadIndex();
		const span = index.spans[spanId];
		if (!span) {
			return;
		}
		delete index.spans[spanId];
		await this.saveIndex();
		try {
			await unlink(join(this.originalsDir, span.file));
		} catch {
			// Best-effort repair.
		}
	}
}
