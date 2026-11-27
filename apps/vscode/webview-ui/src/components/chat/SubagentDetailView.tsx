import type { SubagentChatMessage } from "@shared/proto/cline/task"
import { SubagentIdRequest } from "@shared/proto/cline/task"
import { BrainIcon, ChevronDownIcon, ChevronRightIcon, RefreshCwIcon, SendHorizontalIcon, XCircleIcon } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { TaskServiceClient } from "@/services/grpc-client"
import MarkdownBlock from "../common/MarkdownBlock"

/**
 * M3.2 subagent observability: the three inspection views for one subagent —
 * Conversation History (its own transcript), Active LLM Context (what the
 * next model request will contain), and Persistent Memory (kline topics +
 * its context package). Also hosts user→subagent messaging and per-agent
 * cancellation.
 */

export type SubagentViewTab = "history" | "llm-context" | "memory"

interface SubagentDetailViewProps {
	subAgentId: string
	/** Whether the subagent is believed to be running (drives polling). */
	running: boolean
	/** Called after a successful user-initiated cancel. */
	onCancelled?: () => void
}

const POLL_INTERVAL_MS = 1500

function formatTs(ts: number | undefined): string {
	if (!ts) {
		return ""
	}
	try {
		return new Date(ts).toLocaleTimeString()
	} catch {
		return ""
	}
}

interface MemorySnapshot {
	topicIndex: string
	activeContext: string
	packageRefs: string[]
	packageJson: string
}

interface SubagentMetaChipsProps {
	metaJson: string
}

export default function SubagentDetailView({ subAgentId, running, onCancelled }: SubagentDetailViewProps) {
	const [tab, setTab] = useState<SubagentViewTab>("history")
	const [messages, setMessages] = useState<SubagentChatMessage[]>([])
	const [source, setSource] = useState<string>("")
	const [memory, setMemory] = useState<MemorySnapshot | undefined>()
	const [sendText, setSendText] = useState("")
	const [sending, setSending] = useState(false)
	const [deliveryNotice, setDeliveryNotice] = useState<string | undefined>()
	const [cancelling, setCancelling] = useState(false)
	const [expanded, setExpanded] = useState(true)

	const refresh = useCallback(async () => {
		try {
			const conversation = await TaskServiceClient.getSubagentConversation(
				SubagentIdRequest.create({ subagentId: subAgentId }),
			)
			setMessages(conversation.messages ?? [])
			setSource(conversation.source ?? "")
		} catch {
			// Transcript read failures are non-fatal; keep the last snapshot.
		}
	}, [subAgentId])

	// Live transcript: poll while the subagent runs; single fetch otherwise.
	useEffect(() => {
		void refresh()
		if (!running) {
			return
		}
		const interval = setInterval(() => {
			void refresh()
		}, POLL_INTERVAL_MS)
		return () => clearInterval(interval)
	}, [refresh, running])

	// Memory is only loaded for the memory tab (read-only snapshot).
	useEffect(() => {
		if (tab !== "memory" || memory) {
			return
		}
		void TaskServiceClient.getSubagentMemory(SubagentIdRequest.create({ subagentId: subAgentId }))
			.then((snapshot) => {
				setMemory({
					topicIndex: snapshot.topicIndex ?? "",
					activeContext: snapshot.activeContext ?? "",
					packageRefs: snapshot.packageRefs ?? [],
					packageJson: snapshot.packageJson ?? "",
				})
			})
			.catch(() => {
				setMemory({ topicIndex: "", activeContext: "", packageRefs: [], packageJson: "" })
			})
	}, [tab, memory, subAgentId])

	const handleSend = async () => {
		const text = sendText.trim()
		if (!text || sending) {
			return
		}
		setSending(true)
		setDeliveryNotice(undefined)
		try {
			const result = await TaskServiceClient.sendSubagentMessage(SubagentIdRequest.create({ subagentId: subAgentId, text }))
			setDeliveryNotice(
				result.delivered
					? "Message queued — delivered at the subagent's next model request."
					: "Subagent already finished — message dropped (not forwarded to the main task).",
			)
			if (result.delivered) {
				setSendText("")
			}
		} catch {
			setDeliveryNotice("Failed to queue the message.")
		} finally {
			setSending(false)
		}
	}

	const handleCancel = async () => {
		if (cancelling) {
			return
		}
		setCancelling(true)
		try {
			const result = await TaskServiceClient.cancelSubagent(SubagentIdRequest.create({ subagentId: subAgentId }))
			if (result.aborted) {
				onCancelled?.()
			}
		} catch {
			// Cancellation failures surface via the running status staying live.
		} finally {
			setCancelling(false)
		}
	}

	const totalChars = messages.reduce((acc, message) => acc + (message.text?.length ?? 0), 0)
	const assistantTurns = messages.filter((message) => message.role === "assistant").length
	const lastAssistantIndex = (() => {
		for (let index = messages.length - 1; index >= 0; index--) {
			if (messages[index].role === "assistant") {
				return index
			}
		}
		return -1
	})()

	const tabs = [
		["history", "Conversation History"],
		["llm-context", "Active LLM Context"],
		["memory", "Persistent Memory"],
	] as const

	return (
		<div
			className="mt-2 rounded-xs border border-editor-group-border"
			style={{ backgroundColor: "var(--vscode-editor-background)" }}>
			<button
				aria-label={expanded ? "Collapse subagent inspection" : "Expand subagent inspection"}
				className="w-full flex items-center gap-1 px-2 py-1 text-[11px] opacity-80 bg-transparent border-0 cursor-pointer text-left text-foreground"
				onClick={() => setExpanded((prev) => !prev)}
				type="button">
				{expanded ? <ChevronDownIcon className="size-2 shrink-0" /> : <ChevronRightIcon className="size-2 shrink-0" />}
				<BrainIcon className="size-2 shrink-0" />
				<span className="shrink-0">Subagent inspector</span>
				<span className="opacity-60 truncate">({subAgentId})</span>
			</button>

			{expanded && (
				<div className="px-2 pb-2">
					<div className="flex items-center gap-2 mb-1 flex-wrap">
						{tabs.map(([value, label]) => (
							<button
								aria-label={`Show ${label}`}
								className={`text-[11px] px-1.5 py-0.5 rounded-xs border-0 cursor-pointer ${
									tab === value ? "font-bold" : "opacity-70"
								}`}
								key={value}
								onClick={() => setTab(value)}
								style={{
									backgroundColor: tab === value ? "var(--vscode-button-background)" : "transparent",
									color: tab === value ? "var(--vscode-button-foreground)" : "inherit",
								}}
								type="button">
								{label}
							</button>
						))}
						<button
							aria-label="Refresh transcript"
							className="ml-auto flex items-center gap-1 text-[11px] opacity-70 bg-transparent border-0 p-0 cursor-pointer text-foreground"
							onClick={() => void refresh()}
							type="button">
							<RefreshCwIcon className="size-2" />
							Refresh
						</button>
					</div>

					{tab === "history" && (
						<div className="max-h-72 overflow-y-auto text-xs space-y-1.5">
							{messages.length === 0 && (
								<div className="opacity-60">
									{running
										? "Waiting for the subagent's first model request…"
										: "No persisted transcript found."}
								</div>
							)}
							{messages.map((message) => (
								<div className="break-words" key={`${message.ts}-${message.role}-${message.text?.length ?? 0}`}>
									<span className="opacity-60 mr-1 font-mono text-[10px]">
										{formatTs(Number(message.ts)) || message.role}
									</span>
									<span className={message.role === "user" ? "font-bold" : ""}>{message.role}</span>
									<MarkdownBlock markdown={message.text || "*(empty)*"} />
									{message.metaJson && <SubagentMetaChips metaJson={message.metaJson} />}
								</div>
							))}
						</div>
					)}

					{tab === "llm-context" && (
						<div className="max-h-72 overflow-y-auto text-xs space-y-1">
							<div className="opacity-70 mb-1">
								{messages.length} messages · {assistantTurns} assistant turns · ~{totalChars} chars. These are the
								messages the subagent's next model request will include — its own conversation, never the main
								task's. The system prompt and tool schemas are part of the real request but not shown here.
							</div>
							{lastAssistantIndex >= 0 && (
								<div className="opacity-80">
									<div className="font-bold mb-0.5">Last assistant turn</div>
									<MarkdownBlock markdown={messages[lastAssistantIndex].text || "*(empty)*"} />
								</div>
							)}
							{messages.length === 0 && <div className="opacity-60">No context yet.</div>}
						</div>
					)}

					{tab === "memory" && (
						<div className="max-h-72 overflow-y-auto text-xs space-y-2">
							{!memory && <div className="opacity-60">Loading memory snapshot…</div>}
							{memory && (
								<div>
									<div>
										<div className="font-bold mb-0.5">Topic index</div>
										{memory.topicIndex ? (
											<MarkdownBlock markdown={memory.topicIndex} />
										) : (
											<div className="opacity-60">No kline topic index for this session.</div>
										)}
									</div>
									<div>
										<div className="font-bold mb-0.5">Active context</div>
										{memory.activeContext ? (
											<MarkdownBlock markdown={memory.activeContext} />
										) : (
											<div className="opacity-60">No active context recorded.</div>
										)}
									</div>
									{memory.packageRefs.length > 0 && (
										<div>
											<div className="font-bold mb-0.5">Context package references</div>
											<ul className="list-disc pl-4 opacity-80">
												{memory.packageRefs.map((ref) => (
													<li className="font-mono text-[10px] break-all" key={ref}>
														{ref}
													</li>
												))}
											</ul>
										</div>
									)}
								</div>
							)}
						</div>
					)}
					{running && (
						<div className="mt-2 flex items-start gap-1.5">
							<textarea
								aria-label="Message this subagent"
								className="flex-1 min-w-0 text-xs p-1 rounded-xs resize-y"
								disabled={sending}
								onChange={(event) => setSendText(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter" && !event.shiftKey) {
										event.preventDefault()
										void handleSend()
									}
								}}
								placeholder="Message this subagent (delivered at its next model request)…"
								rows={2}
								value={sendText}
							/>
							<div className="flex flex-col gap-1">
								<button
									aria-label="Send message to subagent"
									className="flex items-center gap-1 text-[11px] px-1.5 py-1 rounded-xs border-0 cursor-pointer"
									disabled={sending || !sendText.trim()}
									onClick={() => void handleSend()}
									style={{
										backgroundColor: "var(--vscode-button-background)",
										color: "var(--vscode-button-foreground)",
									}}
									type="button">
									<SendHorizontalIcon className="size-2" />
									Send
								</button>
								<button
									aria-label="Cancel this subagent"
									className="flex items-center gap-1 text-[11px] px-1.5 py-1 rounded-xs cursor-pointer text-error"
									disabled={cancelling}
									onClick={() => void handleCancel()}
									style={{ backgroundColor: "transparent", border: "1px solid var(--vscode-input-border)" }}
									type="button">
									<XCircleIcon className="size-2" />
									{cancelling ? "Cancelling…" : "Cancel agent"}
								</button>
							</div>
						</div>
					)}
					{deliveryNotice && (
						<button
							aria-label="Dismiss delivery notice"
							className="mt-1 block text-left text-[10px] opacity-70 bg-transparent border-0 p-0 cursor-pointer text-foreground"
							onClick={() => setDeliveryNotice(undefined)}
							type="button">
							{deliveryNotice}
						</button>
					)}
					{source === "persisted" && (
						<div className="mt-1 text-[10px] opacity-50">
							Showing the persisted transcript — this subagent has finished.
						</div>
					)}
				</div>
			)}
		</div>
	)
}

/** Renders structured tool_use/tool_result metadata as compact rows. */
function SubagentMetaChips({ metaJson }: SubagentMetaChipsProps) {
	const parts = (() => {
		try {
			return JSON.parse(metaJson) as Array<Record<string, unknown>>
		} catch {
			return []
		}
	})()
	if (parts.length === 0) {
		return null
	}
	return (
		<div className="mt-0.5 space-y-0.5">
			{parts.map((part) => {
				const isUse = part.kind === "tool_use"
				const label = isUse ? `tool_use ${part.name ?? ""}` : `tool_result ${part.name ?? ""}`
				const detail = isUse ? JSON.stringify(part.input ?? {}) : String(part.content ?? "").slice(0, 400)
				return (
					<div
						className="font-mono text-[10px] opacity-70 break-all"
						key={`${part.kind}-${String(part.name ?? "")}-${String(part.content ?? "").slice(0, 40)}`}>
						<span className={part.isError ? "text-error" : ""}>{label}</span>
						{detail ? <span>{` ${detail}`}</span> : null}
					</div>
				)
			})}
		</div>
	)
}
