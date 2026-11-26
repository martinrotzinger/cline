import { describe, expect, it } from "bun:test"
import { flattenSubagentMessage } from "../subagent-flatten"

describe("flattenSubagentMessage", () => {
	it("passes string content through as text", () => {
		const result = flattenSubagentMessage({
			role: "assistant",
			content: "plain answer",
			ts: 123,
		} as never)

		expect(result.role).toBe("assistant")
		expect(result.text).toBe("plain answer")
		expect(result.ts).toBe(123)
		expect(result.metaJson).toBe("")
	})

	it("extracts text and thinking inline, tools as meta JSON", () => {
		const result = flattenSubagentMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "reasoning about it" },
				{ type: "text", text: "running tool" },
				{ type: "tool_use", id: "tu_1", name: "read_file", input: { path: "a.ts" } },
			],
			ts: 5,
		} as never)

		expect(result.text).toBe("[thinking]\nreasoning about it\nrunning tool")
		const meta = JSON.parse(result.metaJson) as Array<Record<string, unknown>>
		expect(meta).toHaveLength(1)
		expect(meta[0]).toEqual({ kind: "tool_use", id: "tu_1", name: "read_file", input: { path: "a.ts" } })
	})

	it("maps tool_result content arrays to text and preserves is_error", () => {
		const result = flattenSubagentMessage({
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "tu_1",
					name: "read_file",
					content: [
						{ type: "text", text: "line one" },
						{ type: "image", source: {} },
					],
					is_error: true,
				},
			],
			ts: 7,
		} as never)

		expect(result.role).toBe("user")
		const meta = JSON.parse(result.metaJson) as Array<Record<string, unknown>>
		expect(meta).toHaveLength(1)
		expect(meta[0]).toEqual({
			kind: "tool_result",
			toolUseId: "tu_1",
			name: "read_file",
			content: "line one\n[image]",
			isError: true,
		})
	})

	it("renders non-text blocks as placeholders", () => {
		const result = flattenSubagentMessage({
			role: "assistant",
			content: [
				{ type: "image", source: {} },
				{ type: "file", path: "docs/x.md" },
				{ type: "redacted_thinking", data: "..." },
			],
			ts: 9,
		} as never)

		expect(result.text).toContain("[image]")
		expect(result.text).toContain("[file: docs/x.md]")
		expect(result.text).toContain("[redacted thinking]")
		expect(result.metaJson).toBe("")
	})
})
