import type * as LlmsProviders from "@cline/llms"
import { SubagentChatMessage } from "@shared/proto/cline/task"

/**
 * Flattens a subagent conversation message into the proto shape sent to the
 * webview: text content inline, tool calls/results as structured meta JSON so
 * the UI can render them as tool rows.
 */
export function flattenSubagentMessage(message: LlmsProviders.MessageWithMetadata): SubagentChatMessage {
	const content = message.content
	const textParts: string[] = []
	const metaParts: Record<string, unknown>[] = []

	if (typeof content === "string") {
		textParts.push(content)
	} else {
		for (const block of content) {
			switch (block.type) {
				case "text":
					textParts.push(block.text)
					break
				case "thinking":
					// Reasoning is shown as an indented block, not hidden.
					textParts.push(`[thinking]\n${block.thinking}`)
					break
				case "tool_use":
					metaParts.push({
						kind: "tool_use",
						id: block.id,
						name: block.name,
						input: block.input,
					})
					break
				case "tool_result":
					metaParts.push({
						kind: "tool_result",
						toolUseId: block.tool_use_id,
						name: block.name,
						content:
							typeof block.content === "string"
								? block.content
								: block.content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n"),
						isError: block.is_error === true,
					})
					break
				case "image":
					textParts.push("[image]")
					break
				case "media":
					textParts.push("[media]")
					break
				case "file":
					textParts.push(`[file: ${block.path}]`)
					break
				case "redacted_thinking":
					textParts.push("[redacted thinking]")
					break
			}
		}
	}

	return SubagentChatMessage.create({
		role: message.role,
		text: textParts.join("\n"),
		ts: message.ts ?? 0,
		metaJson: metaParts.length > 0 ? JSON.stringify(metaParts) : "",
	})
}
