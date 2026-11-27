// @jsxImportSource @opentui/react

// ---------------------------------------------------------------------------
// Subagents view: live list of delegated subagents with per-subagent
// inspection tabs (Conversation / Active Context / Memory), direct messaging
// and cancellation.
//
// Data sources:
//   - SubAgentsApi.getSnapshots(): live per-subagent state folded from the
//     AgentEvent stream (registry in runtime/subagents/subagent-registry.ts)
//   - SubAgentsApi.list(): live control info (role/task/running) from the
//     sub-agent control service; also enriches registry snapshots
//   - readConversation / readMemory / getActiveContext: per-subagent
//     inspection; all fail soft (empty) when the service is unavailable
// ---------------------------------------------------------------------------

import type { ScrollBoxRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/react";
import type { ChoiceContext } from "@opentui-ui/dialog";
import { useDialogKeyboard } from "@opentui-ui/dialog/react";
import {
	type MutableRefObject,
	type Ref,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { ActiveContextSnapshot } from "../../runtime/subagents/active-context-capture";
import type {
	SubAgentSnapshot,
	SubAgentTranscriptEntry,
} from "../../runtime/subagents/subagent-registry";
import { redactSecrets } from "../../utils/redact-secrets";
import { useDialogPalette } from "../hooks/use-theme";
import type { SubAgentDetailTab, SubAgentsApi } from "../types";

const DETAIL_TABS: Array<{ id: SubAgentDetailTab; label: string }> = [
	{ id: "conversation", label: "Conversation" },
	{ id: "context", label: "Active Context" },
	{ id: "memory", label: "Memory" },
];

const REFRESH_INTERVAL_MS = 2000;
const MAX_LIST_ROWS = 12;
const MAX_TRANSCRIPT_ENTRIES = 72;

export type SubAgentRow = {
	subAgentId: string;
	snapshot?: SubAgentSnapshot;
	live?: {
		role: "context" | "worker";
		task: string;
		running: boolean;
	};
};

type SubAgentKeyEvent = {
	name?: string;
	ctrl?: boolean;
	shift?: boolean;
};

type MemoryView = {
	topicIndex: string;
	activeContext: string;
	packageRefs: string[];
	packageJson?: string;
};

type Palette = {
	selection: string;
	textOnSelection: string;
	success: string;
	error: string;
	warning: string;
};

function statusLabel(status: SubAgentSnapshot["status"]): string {
	switch (status) {
		case "running":
			return "running";
		case "completed":
			return "done";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
		case "interrupted":
			return "interrupted";
	}
}

function statusColor(
	status: SubAgentSnapshot["status"],
	palette: Palette,
): string | undefined {
	switch (status) {
		case "running":
		case "interrupted":
			return palette.warning;
		case "completed":
			return palette.success;
		case "failed":
		case "cancelled":
			return palette.error;
	}
}

function truncateText(text: string, max: number): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	if (singleLine.length <= max) return singleLine;
	return `${singleLine.slice(0, Math.max(0, max - 1))}…`;
}

function mergeRows(
	snapshots: SubAgentSnapshot[],
	live: Awaited<ReturnType<SubAgentsApi["list"]>>,
): SubAgentRow[] {
	const rows: SubAgentRow[] = snapshots.map((snapshot) => ({
		subAgentId: snapshot.subAgentId,
		snapshot,
	}));
	for (const info of live) {
		const existing = rows.find((row) => row.subAgentId === info.subAgentId);
		if (existing) {
			existing.live = {
				role: info.role,
				task: info.task,
				running: info.running,
			};
		} else {
			rows.push({
				subAgentId: info.subAgentId,
				live: { role: info.role, task: info.task, running: info.running },
			});
		}
	}
	return rows;
}

function rowTitle(row: SubAgentRow, maxLen: number): string {
	const task = row.snapshot?.task ?? row.live?.task;
	if (task) return truncateText(task, maxLen);
	return truncateText(row.subAgentId, maxLen);
}

// Stable React keys without array indices: transcript entries and captured
// context messages are stable objects for the lifetime of a snapshot;
// persisted lines are content-addressed.
const objectKeyIds = new WeakMap<object, number>();
const stringKeyIds = new Map<string, number>();
let nextKeyId = 1;

function stableKey(value: object): number {
	let id = objectKeyIds.get(value);
	if (id === undefined) {
		id = nextKeyId;
		nextKeyId += 1;
		objectKeyIds.set(value, id);
	}
	return id;
}

function lineKey(line: string): number {
	let id = stringKeyIds.get(line);
	if (id === undefined) {
		id = nextKeyId;
		nextKeyId += 1;
		stringKeyIds.set(line, id);
	}
	return id;
}

function formatEntryLine(entry: SubAgentTranscriptEntry): {
	label: string;
	text: string;
} {
	switch (entry.kind) {
		case "text":
			return { label: "", text: entry.text };
		case "reasoning":
			return { label: "thinking", text: entry.text };
		case "tool":
			return {
				label: "tool",
				text: entry.toolResult
					? `${entry.text} → ${truncateText(entry.toolResult, 120)}`
					: entry.text,
			};
		case "status":
			return { label: "", text: entry.text };
	}
}

function SubAgentTranscript(props: { snapshot: SubAgentSnapshot }) {
	const entries = props.snapshot.entries.slice(-MAX_TRANSCRIPT_ENTRIES);
	return (
		<box flexDirection="column" gap={1}>
			{entries.map((entry) => {
				const { label, text } = formatEntryLine(entry);
				if (!text && !entry.streaming) {
					return null;
				}
				const key = stableKey(entry);
				if (entry.kind === "text") {
					return (
						<text key={key}>
							{text}
							{entry.streaming ? "▍" : ""}
						</text>
					);
				}
				return (
					<text key={key} fg="gray">
						{label ? `[${label}] ` : ""}
						{text}
						{entry.streaming ? "…" : ""}
					</text>
				);
			})}
			{props.snapshot.entries.some((entry) => entry.streaming) && (
				<text fg="gray">…streaming…</text>
			)}
		</box>
	);
}

function ConversationTab(props: {
	snapshot?: SubAgentSnapshot;
	persisted: string[] | undefined;
}) {
	const hasLive = (props.snapshot?.entries.length ?? 0) > 0;
	return (
		<box flexDirection="column" gap={1}>
			{hasLive && props.snapshot && (
				<>
					<text fg="gray">
						{props.snapshot.restored
							? "─ restored transcript (from persisted session) ─"
							: "─ live transcript ─"}
					</text>
					<SubAgentTranscript snapshot={props.snapshot} />
				</>
			)}
			{props.persisted && props.persisted.length > 0 && (
				<>
					<text fg="gray">
						{hasLive ? "─ persisted conversation ─" : "─ conversation ─"}
					</text>
					{props.persisted.map((line) => (
						<text key={lineKey(line)} fg="gray">
							{line}
						</text>
					))}
				</>
			)}
			{!hasLive && (!props.persisted || props.persisted.length === 0) && (
				<text fg="gray">No conversation recorded for this subagent yet.</text>
			)}
		</box>
	);
}

function ContextTab(props: { context: ActiveContextSnapshot }) {
	const { context } = props;
	return (
		<box flexDirection="column" gap={1}>
			<text fg="gray">
				Exact model context captured on the agent's last model request.
			</text>
			{context.systemPrompt ? (
				<box flexDirection="column">
					<text fg="gray">
						system prompt ({context.systemPrompt.length} chars, redacted):
					</text>
					<text>{truncateText(redactSecrets(context.systemPrompt), 1200)}</text>
				</box>
			) : (
				<text fg="gray">system prompt: (none captured)</text>
			)}
			<text fg="gray">
				messages: {context.totalMessages}
				{context.messagesTruncated ? " (windowed)" : ""}
			</text>
			{context.messages.map((message, index) => (
				<box key={stableKey(message)} flexDirection="column">
					<text fg="gray">
						{index + 1}. {message.role} ({message.contentChars} chars)
					</text>
					<text paddingLeft={2}>
						{truncateText(redactSecrets(message.preview), 300) || "(empty)"}
					</text>
				</box>
			))}
			{context.toolNames.length === 0 ? (
				<text fg="gray">tools: (none)</text>
			) : (
				<text fg="gray">
					tools ({context.toolNames.length}): {context.toolNames.join(", ")}
				</text>
			)}
		</box>
	);
}

function MemoryTab(props: { memory: MemoryView | undefined }) {
	if (!props.memory) {
		return (
			<text fg="gray">
				No persistent memory available (memory requires kline compaction mode).
			</text>
		);
	}
	return (
		<box flexDirection="column" gap={1}>
			<text fg="gray">topic index (redacted):</text>
			<text>
				{truncateText(redactSecrets(props.memory.topicIndex), 800) || "(empty)"}
			</text>
			<text fg="gray">active context (redacted):</text>
			<text>
				{truncateText(redactSecrets(props.memory.activeContext), 800) ||
					"(empty)"}
			</text>
			{props.memory.packageRefs.length > 0 && (
				<>
					<text fg="gray">context package refs:</text>
					{props.memory.packageRefs.map((ref) => (
						<text key={ref}>{ref}</text>
					))}
				</>
			)}
			{props.memory.packageJson && (
				<>
					<text fg="gray">context package (redacted):</text>
					<text>
						{truncateText(redactSecrets(props.memory.packageJson), 800)}
					</text>
				</>
			)}
		</box>
	);
}

const TAB_HINT =
	"↑/↓ select · tab tab-view · m message · x cancel · r refresh · pgup/pgdn scroll · esc close";

export function SubagentsContent(props: {
	api: SubAgentsApi;
	onDismiss: () => void;
	/** Live dialog id from the dialog context; keys are gated on topmost id. */
	dialogId: import("@opentui-ui/dialog").DialogId;
}) {
	const palette = useDialogPalette() as unknown as Palette;
	const { height: termHeight } = useTerminalDimensions();
	const [snapshotsVersion, setSnapshotsVersion] = useState(0);
	const [liveInfos, setLiveInfos] = useState<
		Awaited<ReturnType<SubAgentsApi["list"]>>
	>([]);
	const [selected, setSelected] = useState(0);
	const [tab, setTab] = useState<SubAgentDetailTab>("conversation");
	const [persistedLines, setPersistedLines] = useState<string[] | undefined>(
		undefined,
	);
	const [activeContext, setActiveContext] = useState<
		ActiveContextSnapshot | undefined
	>(undefined);
	const [memory, setMemory] = useState<MemoryView | undefined>(undefined);
	const [composing, setComposing] = useState(false);
	const [statusMessage, setStatusMessage] = useState<string | null>(null);
	const composeTextRef = useRef("");
	const detailScrollRef = useRef<ScrollBoxRenderable | null>(null);
	const composeRef = useRef<{ focus: () => void } | null>(null);

	// Live snapshots: re-render on every registry change.
	useEffect(() => {
		return props.api.subscribe(() => setSnapshotsVersion((v) => v + 1));
	}, [props.api]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: snapshotsVersion is a re-render tick bumped by the snapshot subscription
	const snapshots = useMemo(
		() => props.api.getSnapshots(),
		[props.api, snapshotsVersion],
	);

	const refreshLiveList = useCallback(async () => {
		const infos = await props.api.list();
		setLiveInfos(infos);
	}, [props.api]);

	useEffect(() => {
		void refreshLiveList();
		const interval = setInterval(() => {
			void refreshLiveList();
		}, REFRESH_INTERVAL_MS);
		return () => clearInterval(interval);
	}, [refreshLiveList]);

	const rows = useMemo(
		() => mergeRows(snapshots, liveInfos),
		[snapshots, liveInfos],
	);

	const safeSelected = Math.min(selected, Math.max(0, rows.length - 1));
	const selectedRow = rows[safeSelected];
	const selectedId = selectedRow?.subAgentId ?? "";
	const selectedSnapshot = selectedRow?.snapshot;

	// Detail data loading (persisted conversation / active context / memory).
	// Fails soft: inspection is best-effort by design.
	// biome-ignore lint/correctness/useExhaustiveDependencies: snapshotsVersion re-runs detail loading when new transcript data arrives
	useEffect(() => {
		let disposed = false;
		setPersistedLines(undefined);
		setActiveContext(undefined);
		setMemory(undefined);
		// Reset the detail scrollbox: switching tabs swaps shorter content in
		// while the old scroll offset may sit past the new content's end,
		// which renders as a blank viewport.
		detailScrollRef.current?.scrollTo(0);
		if (!selectedId) return;
		if (tab === "conversation") {
			void props.api.readConversation(selectedId).then((messages) => {
				if (disposed) return;
				setPersistedLines(
					messages.map((message) => {
						const content =
							typeof message.content === "string"
								? message.content
								: Array.isArray(message.content)
									? message.content
											.map((part) =>
												typeof part === "string"
													? part
													: ((part as { text?: string }).text ??
														`[${(part as { type?: string }).type ?? "block"}]`),
											)
											.join(" ")
									: JSON.stringify(message.content);
						return `${message.role}: ${truncateText(redactSecrets(content ?? ""), 200)}`;
					}),
				);
			});
		} else if (tab === "context") {
			setActiveContext(props.api.getActiveContext(selectedId));
		} else {
			void props.api.readMemory(selectedId).then((snapshot) => {
				if (!disposed) setMemory(snapshot);
			});
		}
		return () => {
			disposed = true;
		};
	}, [selectedId, tab, props.api, snapshotsVersion]);

	const startCompose = useCallback(() => {
		setStatusMessage(null);
		setComposing(true);
	}, []);

	const submitCompose = useCallback(async () => {
		const text = composeTextRef.current.trim();
		if (!text || !selectedId) {
			setComposing(false);
			composeTextRef.current = "";
			return;
		}
		composeTextRef.current = "";
		setComposing(false);
		const result = await props.api.send(selectedId, text);
		setStatusMessage(
			result.delivered
				? `Message queued to ${selectedId}`
				: `Message NOT delivered to ${selectedId} (finished or control unavailable)`,
		);
		void refreshLiveList();
	}, [selectedId, props.api, refreshLiveList]);

	const cancelSelected = useCallback(async () => {
		if (!selectedId) return;
		const result = await props.api.abort(selectedId);
		setStatusMessage(
			result.aborted
				? `Cancelled ${selectedId}`
				: `Could not cancel ${selectedId} (finished or control unavailable)`,
		);
		void refreshLiveList();
	}, [selectedId, props.api, refreshLiveList]);

	const cycleTab = useCallback((direction: 1 | -1) => {
		setTab((current) => {
			const index = DETAIL_TABS.findIndex((entry) => entry.id === current);
			const next =
				DETAIL_TABS[
					(index + direction + DETAIL_TABS.length) % DETAIL_TABS.length
				];
			return next.id;
		});
	}, []);

	const scrollDetail = useCallback((direction: 1 | -1, fraction: number) => {
		const scrollbox = detailScrollRef.current;
		if (!scrollbox) return;
		scrollbox.scrollBy(direction * scrollbox.height * fraction);
	}, []);

	const handlerRef = useRef<(key: SubAgentKeyEvent | undefined) => void>(
		() => {},
	);
	handlerRef.current = (key) => {
		if (!key) return;
		if (key.ctrl && key.name === "c") {
			props.onDismiss();
			return;
		}
		if (composing) {
			// The compose textarea owns all other keys (Enter submits via its
			// own onSubmit); only esc cancels compose mode here.
			if (key.name === "escape") {
				setComposing(false);
				composeTextRef.current = "";
			}
			return;
		}
		if (key.name === "escape") {
			props.onDismiss();
			return;
		}
		if (key.name === "up" || (key.ctrl && key.name === "p")) {
			setSelected((s) => {
				const len = rows.length;
				return len === 0 ? 0 : s <= 0 ? len - 1 : s - 1;
			});
			return;
		}
		if (key.name === "down" || (key.ctrl && key.name === "n")) {
			setSelected((s) => {
				const len = rows.length;
				return len === 0 ? 0 : s >= len - 1 ? 0 : s + 1;
			});
			return;
		}
		if (key.name === "tab" && !key.shift) {
			cycleTab(1);
			return;
		}
		if (key.name === "tab" && key.shift) {
			cycleTab(-1);
			return;
		}
		if (key.name === "left") {
			cycleTab(-1);
			return;
		}
		if (key.name === "right") {
			cycleTab(1);
			return;
		}
		if (key.name === "m" || key.name === "return" || key.name === "enter") {
			startCompose();
			return;
		}
		if (key.name === "x") {
			void cancelSelected();
			return;
		}
		if (key.name === "r") {
			setStatusMessage("Refreshing subagents...");
			void refreshLiveList().then(() => setStatusMessage(null));
			return;
		}
		if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
			scrollDetail(-1, 0.5);
			return;
		}
		if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
			scrollDetail(1, 0.5);
		}
	};

	useDialogKeyboard((key) => handlerRef.current(key), props.dialogId);

	const listWindow = useMemo(() => {
		if (rows.length <= MAX_LIST_ROWS) {
			return { items: rows, startIndex: 0 };
		}
		const half = Math.floor(MAX_LIST_ROWS / 2);
		let start = Math.max(0, safeSelected - half);
		const end = Math.min(rows.length, start + MAX_LIST_ROWS);
		if (end - start < MAX_LIST_ROWS) start = Math.max(0, end - MAX_LIST_ROWS);
		return { items: rows.slice(start, end), startIndex: start };
	}, [rows, safeSelected]);

	const runningCount = rows.filter(
		(row) => (row.snapshot?.status ?? "running") === "running",
	).length;
	// The modal content box is narrower than the terminal, so the list width
	// must not be derived from terminal width — a 200-col terminal yielded an
	// 80-col list that consumed the whole modal and squeezed the detail pane
	// to zero columns. Fixed list width keeps the detail pane visible.
	const listWidth = 34;
	const titleMaxLen = listWidth - 12;
	// Fixed-height detail viewport: a scrollbox with flexGrow inside this
	// content-sized modal resolves to zero height and clips all content, so
	// the detail tabs (conversation/context/memory) rendered blank. Cap it
	// against the terminal so the modal never overflows.
	const detailHeight = Math.max(6, Math.min(14, termHeight - 12));
	const activeTabLabel =
		DETAIL_TABS.find((entry) => entry.id === tab)?.label ?? tab;

	return (
		<box flexDirection="column" paddingX={1} flexGrow={1} height="100%">
			<text>
				Subagents — {runningCount} running / {rows.length} total
			</text>

			{rows.length === 0 ? (
				<box flexDirection="column" gap={1} marginTop={1}>
					<text fg="gray">
						No subagents in this session yet. Delegated subagents (context
						preparation, workers) appear here live as soon as the main agent
						spawns them.
					</text>
					<text fg="gray">
						<em>Esc to close</em>
					</text>
				</box>
			) : (
				<box flexDirection="row" marginTop={1} flexGrow={1}>
					<box flexDirection="column" width={listWidth} flexShrink={0}>
						{listWindow.items.map((row, i) => {
							const absIdx = listWindow.startIndex + i;
							const isSel = absIdx === safeSelected;
							const status = row.snapshot?.status ?? "running";
							const statusText = statusLabel(status);
							return (
								<box
									key={row.subAgentId}
									flexDirection="row"
									height={1}
									overflow="hidden"
									backgroundColor={isSel ? palette.selection : undefined}
								>
									<text
										fg={isSel ? palette.textOnSelection : "gray"}
										flexShrink={0}
									>
										{isSel ? "❯ " : "  "}
									</text>
									<text
										fg={
											isSel
												? palette.textOnSelection
												: statusColor(status, palette)
										}
										flexShrink={0}
									>
										{statusText}
									</text>
									<text
										fg={isSel ? palette.textOnSelection : undefined}
										flexGrow={1}
									>
										{"  "}
										{rowTitle(row, titleMaxLen)}
									</text>
								</box>
							);
						})}
					</box>
					<DetailPane
						palette={palette}
						tab={tab}
						snapshot={selectedSnapshot}
						persisted={persistedLines}
						activeContext={activeContext}
						memory={memory}
						scrollRef={detailScrollRef}
						height={detailHeight}
					/>
				</box>
			)}
			{composing && (
				<ComposeBar
					palette={palette}
					textRef={composeTextRef}
					inputRef={composeRef}
					onSubmit={() => void submitCompose()}
				/>
			)}
			{statusMessage && (
				<text fg="gray" marginTop={1}>
					{statusMessage}
				</text>
			)}
			<text fg="gray" marginTop={1}>
				<em>
					{composing
						? "Enter send · Esc cancel message"
						: `${activeTabLabel}: ${TAB_HINT}`}
				</em>
			</text>
		</box>
	);
}

function formatUsage(usage: SubAgentSnapshot["usage"]): string {
	if (!usage) return "unavailable";
	const parts = [
		`in ${usage.inputTokens.toLocaleString()}`,
		`out ${usage.outputTokens.toLocaleString()}`,
	];
	if (usage.cost > 0) {
		parts.push(`$${usage.cost.toFixed(4)}`);
	}
	return parts.join(" / ");
}

/** Status/role/iterations/usage summary shown above the detail tabs. */
function SubAgentSummary(props: {
	snapshot: SubAgentSnapshot | undefined;
	palette: Palette;
}) {
	const snapshot = props.snapshot;
	if (!snapshot) return null;
	const role = snapshot.role ? `${snapshot.role} · ` : "";
	const restored = snapshot.restored ? "restored · " : "";
	const status = statusLabel(snapshot.status);
	return (
		<text fg="gray">
			{role}
			{restored}
			{status} · {snapshot.iterations} iterations · usage:{" "}
			{formatUsage(snapshot.usage)}
		</text>
	);
}

function DetailPane(props: {
	palette: Palette;
	tab: SubAgentDetailTab;
	snapshot?: SubAgentSnapshot;
	persisted: string[] | undefined;
	activeContext: ActiveContextSnapshot | undefined;
	memory: MemoryView | undefined;
	scrollRef: MutableRefObject<ScrollBoxRenderable | null>;
	height: number;
}) {
	return (
		<box flexDirection="column" flexGrow={1} paddingLeft={1} overflow="hidden">
			<SubAgentSummary snapshot={props.snapshot} palette={props.palette} />
			<box flexDirection="row" gap={1}>
				{DETAIL_TABS.map((entry) => {
					const isActive = entry.id === props.tab;
					return (
						<text
							key={entry.id}
							fg={isActive ? props.palette.selection : "gray"}
						>
							{isActive ? `[${entry.label}]` : entry.label}
						</text>
					);
				})}
			</box>
			<scrollbox
				ref={props.scrollRef as unknown as Ref<never>}
				height={props.height}
				stickyScroll
				stickyStart="bottom"
			>
				<box flexDirection="column" paddingY={1} gap={1}>
					{props.tab === "conversation" && (
						<ConversationTab
							snapshot={props.snapshot}
							persisted={props.persisted}
						/>
					)}
					{props.tab === "context" &&
						(props.activeContext ? (
							<ContextTab context={props.activeContext} />
						) : (
							<text fg="gray">
								No Active Context captured yet — it is recorded on the
								subagent's first model request.
							</text>
						))}
					{props.tab === "memory" && <MemoryTab memory={props.memory} />}
				</box>
			</scrollbox>
		</box>
	);
}

function ComposeBar(props: {
	palette: Palette;
	textRef: MutableRefObject<string>;
	inputRef: MutableRefObject<{ focus: () => void } | null>;
	onSubmit: () => void;
}) {
	const { inputRef } = props;
	useEffect(() => {
		const timer = setTimeout(() => inputRef.current?.focus(), 0);
		return () => clearTimeout(timer);
	}, [inputRef]);
	return (
		<box flexDirection="row" marginTop={1}>
			<text fg={props.palette.selection}>message ❯ </text>
			<box flexGrow={1}>
				<textarea
					key="subagent-compose"
					ref={(node: unknown) => {
						props.inputRef.current =
							(node as { focus: () => void } | null) ?? null;
					}}
					initialValue=""
					keyBindings={[
						{ name: "return", action: "submit" },
						{ name: "return", shift: true, action: "newline" },
						{ name: "return", ctrl: true, action: "newline" },
					]}
					onContentChange={() => {
						queueMicrotask(() => {
							const ta = props.inputRef.current as {
								plainText?: string;
							} | null;
							props.textRef.current = ta?.plainText ?? "";
						});
					}}
					onSubmit={props.onSubmit}
				/>
			</box>
		</box>
	);
}

export function SubagentsDialogContent(
	props: ChoiceContext<void> & { api: SubAgentsApi },
) {
	const { dismiss, dialogId, api } = props;
	return <SubagentsContent api={api} onDismiss={dismiss} dialogId={dialogId} />;
}
