// ---------------------------------------------------------------------------
// Active Context capture.
//
// The "Active Context" is the exact context a model sees on a given turn:
// system prompt, message history, and tool schemas. The SDK's `beforeModel`
// runtime hook (AgentBeforeModelContext) delivers exactly that — the hook
// runs for the main agent and every subagent (hooks are inherited through
// session config), so one installed hook observes the whole delegation tree.
//
// The hook never mutates the request (returns undefined); it only records a
// display-friendly snapshot. Redaction happens at display time in the TUI.
// ---------------------------------------------------------------------------

import type { AgentHooks } from "@cline/core";

export interface ActiveContextMessagePreview {
	role: string;
	/** Human-readable preview of the message content. */
	preview: string;
	/** Full character length of the serialized content. */
	contentChars: number;
}

export interface ActiveContextSnapshot {
	agentId: string;
	capturedAt: number;
	systemPrompt?: string;
	messages: ActiveContextMessagePreview[];
	/** True when the message list was windowed to fit the preview budget. */
	messagesTruncated: boolean;
	totalMessages: number;
	toolNames: string[];
}

export interface AgentBeforeModelContextLike {
	snapshot: {
		agentId?: string;
		conversationId?: string;
	};
	request: {
		systemPrompt?: string;
		messages?: unknown[];
		tools?: Array<{ name?: string } | string>;
	};
}

export interface ActiveContextCapture {
	/** AgentHooks fragment to merge into the session config hooks. */
	hooks: Pick<AgentHooks, "beforeModel">;
	get(agentId: string): ActiveContextSnapshot | undefined;
	clear(): void;
}

const DEFAULT_MAX_MESSAGES = 200;
const DEFAULT_MAX_PREVIEW_CHARS = 400;
const MAX_SYSTEM_PROMPT_CHARS = 20_000;
const WINDOW_HEAD = 5;
const WINDOW_TAIL_MARKER = "…";

function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max - WINDOW_TAIL_MARKER.length)}${WINDOW_TAIL_MARKER}`;
}

function previewFromContent(content: unknown): string {
	if (content == null) return "";
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content.map(previewFromContent).filter(Boolean).join("\n");
	}
	if (typeof content === "object") {
		const record = content as Record<string, unknown>;
		if (typeof record.text === "string") {
			return record.text;
		}
		if (record.type === "tool_call" || record.type === "tool_use") {
			const name = typeof record.name === "string" ? record.name : "tool";
			const args =
				typeof record.arguments === "string"
					? record.arguments
					: typeof record.input === "string"
						? record.input
						: (JSON.stringify(record.input ?? record.arguments ?? "") ?? "");
			return `[tool call: ${name}] ${truncate(args ?? "", 200)}`;
		}
		if (record.type === "tool_result" || record.type === "tool_output") {
			const output =
				typeof record.output === "string"
					? record.output
					: typeof record.content === "string"
						? record.content
						: (JSON.stringify(record.output ?? record.content ?? "") ?? "");
			return `[tool result] ${truncate(output ?? "", 200)}`;
		}
		try {
			return truncate(JSON.stringify(content) ?? "", 200);
		} catch {
			return String(content);
		}
	}
	return String(content);
}

function windowMessages(
	messages: ActiveContextMessagePreview[],
	max: number,
): { windowed: ActiveContextMessagePreview[]; truncated: boolean } {
	if (messages.length <= max) {
		return { windowed: messages, truncated: false };
	}
	const tailCount = Math.max(0, max - WINDOW_HEAD);
	return {
		windowed: [
			...messages.slice(0, WINDOW_HEAD),
			{
				role: "system",
				preview: `… ${messages.length - WINDOW_HEAD - tailCount} earlier messages omitted …`,
				contentChars: 0,
			},
			...messages.slice(messages.length - tailCount),
		],
		truncated: true,
	};
}

export function createActiveContextCapture(options?: {
	maxMessages?: number;
	maxPreviewChars?: number;
}): ActiveContextCapture {
	const maxMessages = options?.maxMessages ?? DEFAULT_MAX_MESSAGES;
	const maxPreviewChars = options?.maxPreviewChars ?? DEFAULT_MAX_PREVIEW_CHARS;

	const snapshots = new Map<string, ActiveContextSnapshot>();

	const hooks: Pick<AgentHooks, "beforeModel"> = {
		beforeModel: (context) => {
			try {
				const ctx = context as unknown as AgentBeforeModelContextLike;
				const agentId = ctx?.snapshot?.agentId;
				if (!agentId) return undefined;

				const request = ctx.request ?? {};
				const rawMessages = Array.isArray(request.messages)
					? request.messages
					: [];

				const previews: ActiveContextMessagePreview[] = rawMessages.map(
					(message) => {
						const record = (message ?? {}) as Record<string, unknown>;
						const role =
							typeof record.role === "string" ? record.role : "unknown";
						const content = record.content;
						const preview = truncate(
							previewFromContent(content),
							maxPreviewChars,
						);
						let contentChars = 0;
						try {
							contentChars =
								typeof content === "string"
									? content.length
									: (JSON.stringify(content) ?? "").length;
						} catch {
							contentChars = preview.length;
						}
						return { role, preview, contentChars };
					},
				);

				const { windowed, truncated } = windowMessages(previews, maxMessages);

				const toolNames = (request.tools ?? [])
					.map((tool) => (typeof tool === "string" ? tool : (tool?.name ?? "")))
					.filter((name): name is string => name.length > 0);

				snapshots.set(agentId, {
					agentId,
					capturedAt: Date.now(),
					systemPrompt: request.systemPrompt
						? truncate(request.systemPrompt, MAX_SYSTEM_PROMPT_CHARS)
						: undefined,
					messages: windowed,
					messagesTruncated: truncated,
					totalMessages: previews.length,
					toolNames,
				});
			} catch {
				// Inspection must never break the model turn.
			}
			return undefined;
		},
	};

	return {
		hooks,
		get(agentId) {
			return snapshots.get(agentId);
		},
		clear() {
			snapshots.clear();
		},
	};
}
