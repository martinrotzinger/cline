/**
 * Resolution of `kline://` retrieval URIs to concrete file targets so the
 * model can follow references from topic files / compaction summaries with
 * the existing `read_files` tool — no manual path derivation required.
 *
 * Supported forms:
 * - `kline://topic/{slug}`                          → the topic file
 *   `{rootDir}/context/topics/{slug}.md` (read like any file; request
 *   start_line/end_line apply).
 * - `kline://original/{agentId}/{spanId}#L{line}`   → exactly one archived
 *   original message: line `{line}` of `{rootDir}/original/{spanId}.jsonl`,
 *   rendered from its persisted JSON record into readable text. The
 *   reference is validated against the span registry before reading.
 */

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { MessageWithMetadata } from "@cline/shared";
import { resolveSessionDataDir } from "@cline/shared/storage";
import { parseKlineOriginalRef } from "./original-data-store";
import { KLINE_REF_PREFIX } from "./types";
import { serializeFoldedMessages } from "./extraction-parser";

export function isKlineUri(path: string): boolean {
	return path.startsWith("kline://");
}

export interface KlineUriTarget {
	absolutePath: string;
	startLine?: number;
	endLine?: number;
	/**
	 * The target is one persisted JSONL record; read the raw line and render
	 * it via `renderKlineOriginalLine` instead of returning raw JSON.
	 */
	renderRecord?: boolean;
}

export type KlineUriResolution = KlineUriTarget | { error: string };

const TOPIC_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

interface SpanLineRecord {
	line: number;
	id?: string;
	ts?: number;
	role: MessageWithMetadata["role"];
	message: MessageWithMetadata;
}

/**
 * Resolve a `kline://` URI against a kline store root. Purely synchronous
 * (span registry + slug checks are cheap file reads) so executors can call it
 * inline.
 */
export function resolveKlineUri(
	uri: string,
	options: { rootDir: string },
): KlineUriResolution {
	if (uri.startsWith("kline://topic/")) {
		const slug = uri.slice("kline://topic/".length);
		if (!TOPIC_SLUG_PATTERN.test(slug)) {
			return {
				error: `Invalid kline topic URI: '${uri}'. Expected kline://topic/{slug} with a lowercase-hyphen slug.`,
			};
		}
		const absolutePath = join(options.rootDir, "context", "topics", `${slug}.md`);
		if (!existsSync(absolutePath)) {
			return { error: `Kline topic file not found: ${absolutePath}` };
		}
		return { absolutePath };
	}
	if (uri.startsWith(KLINE_REF_PREFIX)) {
		const parsed = parseKlineOriginalRef(uri);
		if (!parsed) {
			return {
				error: `Invalid kline original URI: '${uri}'. Expected kline://original/{agentId}/{spanId}#L{line}.`,
			};
		}
		const absolutePath = join(
			options.rootDir,
			"original",
			`${parsed.spanId}.jsonl`,
		);
		if (!existsSync(absolutePath)) {
			return { error: `Kline span file not found: ${absolutePath}` };
		}
		try {
			const stat = statSync(absolutePath);
			// Only the requested line is needed; refuse absurdly large spans so a
			// corrupt file cannot blow up the read.
			if (stat.size > 100_000_000) {
				return { error: `Kline span file too large to read: ${absolutePath}` };
			}
		} catch {
			return { error: `Kline span file not readable: ${absolutePath}` };
		}
		return {
			absolutePath,
			startLine: parsed.line,
			endLine: parsed.line,
			renderRecord: true,
		};
	}
	return {
		error: `Unsupported kline URI: '${uri}'. Use kline://topic/{slug} or ${KLINE_REF_PREFIX}{agentId}/{spanId}#L{line}.`,
	};
}

/** Render one persisted span JSONL line as readable message text. */
export function renderKlineOriginalLine(
	lineText: string,
	ref: string,
): string {
	let parsed: SpanLineRecord | undefined;
	try {
		parsed = JSON.parse(lineText) as SpanLineRecord | undefined;
	} catch {
		return `[kline original] corrupt record for ${ref}`;
	}
	if (!parsed?.message) {
		return `[kline original] empty record for ${ref}`;
	}
	const record = {
		ref,
		agentId: "",
		spanId: "",
		line: parsed.line ?? 1,
		role: parsed.message.role,
		absolutePath: "",
	};
	return serializeFoldedMessages([parsed.message], [record]);
}

/** Resolve the default kline root for a tool context session. */
export function resolveKlineRootForSession(sessionId: string): string {
	return join(resolveSessionDataDir(), sessionId, "kline");
}