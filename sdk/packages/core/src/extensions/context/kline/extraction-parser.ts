/**
 * Deterministic parsing/validation of the kline extraction LLM response and
 * serialization of folded messages into the extraction prompt input.
 *
 * The response contract is JSON (optionally inside a fenced code block). All
 * validation happens here — the model never mints references or sets
 * `verified` without a backing reference; malformed responses throw
 * `KlineExtractionError` which the strategy turns into a decline → basic
 * fallback.
 */

import type {
	KlineBindingDecision,
	KlineEntry,
	KlineEntryKind,
	KlineExtraction,
	KlineOriginalRecord,
	KlineTopicUpdate,
} from "./types";
import { KLINE_REF_PREFIX } from "./types";

const VALID_KINDS: readonly KlineEntryKind[] = [
	"decision",
	"finding",
	"issue",
	"test-result",
	"open-question",
	"contradiction",
	"state",
];

export class KlineExtractionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "KlineExtractionError";
	}
}

interface RawEntry {
	kind?: unknown;
	verified?: unknown;
	text?: unknown;
	sources?: unknown;
	supersedes?: unknown;
}

interface RawTopicUpdate {
	topic?: unknown;
	overview?: unknown;
	entries?: unknown;
}

interface RawDecision {
	text?: unknown;
	verified?: unknown;
	sources?: unknown;
}

interface RawExtraction {
	activeContext?: unknown;
	bindingDecisions?: unknown;
	topicUpdates?: unknown;
}

/** Pull a JSON object out of a raw model response (direct, fenced, or embedded). */
export function extractJsonBlock(raw: string): unknown {
	const trimmed = raw.trim();
	try {
		return JSON.parse(trimmed);
	} catch {
		// Fall through to fenced/embedded extraction.
	}
	const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
	const candidates: string[] = [];
	if (fenced?.[1]) {
		candidates.push(fenced[1].trim());
	}
	const first = trimmed.indexOf("{");
	const last = trimmed.lastIndexOf("}");
	if (first !== -1 && last > first) {
		candidates.push(trimmed.slice(first, last + 1));
	}
	for (const candidate of candidates) {
		try {
			return JSON.parse(candidate);
		} catch {
			// Try the next candidate.
		}
	}
	throw new KlineExtractionError("extraction response contains no valid JSON");
}

function asStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return value.filter((item): item is string => typeof item === "string");
}

function parseEntry(raw: RawEntry, index: number, warnings: string[]): KlineEntry | undefined {
	if (typeof raw?.text !== "string" || raw.text.trim().length === 0) {
		warnings.push(`entry ${index + 1}: missing text, dropped`);
		return undefined;
	}
	const kind =
		typeof raw.kind === "string" && VALID_KINDS.includes(raw.kind as KlineEntryKind)
			? (raw.kind as KlineEntryKind)
			: "finding";
	if (typeof raw.kind === "string" && !VALID_KINDS.includes(raw.kind as KlineEntryKind)) {
		warnings.push(`entry ${index + 1}: unknown kind '${raw.kind}' treated as 'finding'`);
	}
	const sources = asStringArray(raw.sources).filter((ref) =>
		ref.startsWith(KLINE_REF_PREFIX),
	);
	const supersedes = asStringArray(raw.supersedes);
	return {
		id: "", // assigned by the store (deterministic {spanId}:{n})
		kind,
		verified: raw.verified === true,
		text: raw.text.trim(),
		sources,
		supersedes,
	};
}

/** Parse + validate a model response into a `KlineExtraction`. */
export function parseExtractionResponse(raw: string): KlineExtraction {
	const parsed = extractJsonBlock(raw) as RawExtraction;
	const warnings: string[] = [];

	const activeContext =
		typeof parsed.activeContext === "string" ? parsed.activeContext.trim() : "";
	if (!activeContext) {
		warnings.push("missing or empty activeContext");
	}

	const bindingDecisions: KlineBindingDecision[] = [];
	if (Array.isArray(parsed.bindingDecisions)) {
		for (const rawDecision of parsed.bindingDecisions as RawDecision[]) {
			if (typeof rawDecision?.text !== "string" || !rawDecision.text.trim()) {
				warnings.push("binding decision with missing text, dropped");
				continue;
			}
			const sources = asStringArray(rawDecision.sources).filter((ref) =>
				ref.startsWith(KLINE_REF_PREFIX),
			);
			bindingDecisions.push({
				text: rawDecision.text.trim(),
				verified: rawDecision.verified === true,
				sources,
			});
		}
	} else {
		warnings.push("bindingDecisions missing or not an array");
	}

	const topicUpdates: KlineTopicUpdate[] = [];
	if (Array.isArray(parsed.topicUpdates)) {
		for (const rawTopic of parsed.topicUpdates as RawTopicUpdate[]) {
			if (typeof rawTopic?.topic !== "string" || !rawTopic.topic.trim()) {
				warnings.push("topic update with missing name, dropped");
				continue;
			}
			const entries: KlineEntry[] = [];
			if (Array.isArray(rawTopic.entries)) {
				for (const [index, rawEntry] of (
					rawTopic.entries as RawEntry[]
				).entries()) {
					const entry = parseEntry(rawEntry ?? {}, index, warnings);
					if (entry) {
						entries.push(entry);
					}
				}
			}
			topicUpdates.push({
				topic: rawTopic.topic.trim(),
				...(typeof rawTopic.overview === "string"
					? { overview: rawTopic.overview }
					: {}),
				entries,
			});
		}
	} else {
		warnings.push("topicUpdates missing or not an array");
	}

	return { activeContext, bindingDecisions, topicUpdates, warnings };
}

/** Compact, reference-annotated serialization of the folded messages. */
export function serializeFoldedMessages(
	messages: readonly import("@cline/shared").MessageWithMetadata[],
	records: readonly KlineOriginalRecord[],
): string {
	const refByIndex = new Map<number, string>();
	for (const record of records) {
		refByIndex.set(record.line - 1, record.ref);
	}
	const blocks: string[] = [];
	for (const [index, message] of messages.entries()) {
		const ref = refByIndex.get(index) ?? "(no ref)";
		const parts: string[] = [];
		if (typeof message.content === "string") {
			parts.push(message.content);
		} else {
			for (const part of message.content ?? []) {
				if (part.type === "text") {
					parts.push(part.text);
				} else if (part.type === "tool_use") {
					parts.push(
						`[tool_use ${part.name}] ${JSON.stringify(part.input ?? {})}`,
					);
				} else if (part.type === "tool_result") {
					const content = Array.isArray(part.content)
						? part.content
								.map((c) => (c.type === "text" ? c.text : `[${c.type}]`))
								.join(" ")
						: typeof part.content === "string"
							? part.content
							: "";
					parts.push(`[tool_result] ${content}`);
				} else {
					parts.push(`[${(part as { type: string }).type}]`);
				}
			}
		}
		const body = parts.join("\n").trim() || "(empty message)";
		blocks.push(`---\nREF: ${ref}\nROLE: ${message.role}\n${body}`);
	}
	return blocks.join("\n\n");
}
