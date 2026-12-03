// ---------------------------------------------------------------------------
// Kline M3.3 acceptance — real-CLI restart scenarios.
//
// Drives the BUILT CLI (apps/cli/dist/index.js) in tuistory PTYs against a
// live OpenAI-compatible provider (LiteLLM proxy). Every scenario performs a
// real process restart: the resumed CLI is a NEW process reading only the
// persisted on-disk state — no in-memory carryover is possible.
//
// Data lives in an isolated directory tree (/tmp/kline-m33-acceptance);
// nothing productive is touched. Session/agent identity, metadata, transcripts
// and usage are additionally verified directly against the SQLite session
// index (sessions.db) and the on-disk message artifacts.
//
// Run with:
//   bunx vitest run --config vitest.m33-acceptance.config.ts
// ---------------------------------------------------------------------------

import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchTerminal, type Session } from "tuistory";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

// --- Environment ------------------------------------------------------------

const ACCEPTANCE_ROOT = "/tmp/kline-m33-acceptance";
const DATA_DIR = path.join(ACCEPTANCE_ROOT, "data");
const SESSIONS_DIR = path.join(DATA_DIR, "sessions");
const HOME_DIR = path.join(ACCEPTANCE_ROOT, "home");
const PROJECT_A = path.join(ACCEPTANCE_ROOT, "project");
const PROJECT_B = path.join(ACCEPTANCE_ROOT, "project-b");
const PROJECT_C = path.join(ACCEPTANCE_ROOT, "project-c");
// Vitest resolves __dirname to the SOURCE dir (apps/cli/src), so the built
// CLI lives one level up: apps/cli/dist/index.js.
const DIST_JS = path.resolve(__dirname, "..", "dist", "index.js");
const PID_FILE = path.join(ACCEPTANCE_ROOT, "cli.pid");
// SQLite lives under CLINE_DB_DATA_DIR (data/db/sessions.db) — NOT under the
// session-artifact tree in SESSIONS_DIR. The transcripts do live there:
// SESSIONS_DIR/<rootId>/<rootId>.messages.json (root) and
// SESSIONS_DIR/<rootId>/<agentId>.messages.json (children, see messages_path).
const DB_PATH = path.join(DATA_DIR, "db", "sessions.db");
const HUB_PORT = 39771;
const EVIDENCE_DIR = "/tmp/m33-evidence";

const A_MARKER = "M33-ACCEPTANCE-MARKER-7391";
const A_TURN_DONE = "A-TURN-COMPLETE-7391";
const B_MARKER = "M33-CANCELLED-WORKER-B-4471";
const B_TURN_DONE = "DONE-B";
const B_WORKER_FULL = "WORKER-B-FULL-400";
const C_MARKER = "M33-KILLED-WORKER-C-9042";
const C_WORKER_FULL = "WORKER-C-FULL-500";

const LAUNCH_TIMEOUT_MS = 120_000;
const TURN_TIMEOUT_MS = 10 * 60_000;
const UI_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 90_000;
const DB_TIMEOUT_MS = 120_000;

const sessions: Session[] = [];
const spawnedPids: number[] = [];

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Terminal text may be re-encoded on the way out of the PTY (opentui writes
 * some glyphs double-encoded: `·` arrives as `Â·`, `❯` as `â¯`, `—` as `â` +
 * NBSP). Normalize both spellings so assertions can use the real characters.
 */
function normalizeScreen(text: string): string {
	return text
		.replace(/Â·/g, "·")
		.replace(/â\u00af/g, "❯")
		.replace(/â\u0080\u0094/g, "—")
		.replace(/â\u00a0/g, "—")
		.replace(/â(?=\s|—)/g, "—");
}

/**
 * Whitespace-insensitive form for screen matching. The PTY wraps long lines
 * (inserting newlines + indent), so a typed prompt or summary line never
 * appears verbatim on screen — compacting both sides makes matches robust
 * against wrapping while still requiring every character in order.
 */
function compact(text: string): string {
	return text.replace(/\s+/g, "");
}

/**
 * The region between the two horizontal separators that frame the prompt
 * input row (`────` / `❯ Ask anything...` / `────`). Chat entries and the
 * dialog never render inside it, so it answers "what is in the input box?".
 */
function inputRegionOf(text: string): string {
	const seps = [...text.matchAll(/─{30,}/g)]
		.map((m) => m.index ?? -1)
		.filter((i) => i >= 0);
	if (seps.length >= 2) {
		return text.slice(seps[seps.length - 2], seps[seps.length - 1]);
	}
	return text.slice(-400);
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * The `/agents` header (`Subagents — N running / M total`) is rendered into a
 * narrow modal and gets CLIPPED at the right edge — observed live as
 * `… / 0 tot` without the trailing `al`. All count assertions must therefore
 * match the count token tolerant to clipping: `/ <n> tot[al]`.
 */
function totalRegex(count: number): RegExp {
	return new RegExp(`/\\s*${count}\\s+tot(al)?`);
}

/**
 * A running turn always leaves at least one of these fingerprints on screen:
 * the cancel hint (streaming footer / queued prompts), a spinner frame
 * (thinking indicator or tool row), while a finished turn shows none of them.
 * `Thinking... (esc to cancel)` alone is NOT sufficient — it disappears
 * between streaming phases while the turn keeps running (verified live).
 */
function looksIdle(text: string): boolean {
	if (text.includes("esc to cancel")) return false;
	if (text.includes("Esc cancels turn")) return false;
	return !SPINNER_FRAMES.some((frame) => text.includes(frame));
}

/** Wait (bounded) until the screen matches, with a labeled error on timeout. */
async function waitForScreen(
	session: Session,
	predicate: (text: string) => boolean,
	timeoutMs: number,
	label: string,
): Promise<string> {
	try {
		await session.text({
			waitFor: (raw) => predicate(normalizeScreen(raw)),
			timeout: timeoutMs,
		});
	} catch (error) {
		throw new Error(
			`[${label}] screen predicate not met within ${timeoutMs}ms: ${String(
				error,
			)}`,
		);
	}
	return normalizeScreen(await session.text({ timeout: 15_000 }));
}

/**
 * Wait until the turn is really over: no cancel hints, no spinner frames, and
 * the screen unchanged across two consecutive samples (a running turn
 * animates its spinner, so the text can never stay identical).
 */
async function waitForIdle(
	session: Session,
	timeoutMs = IDLE_TIMEOUT_MS,
): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	let previous: string | undefined;
	while (Date.now() < deadline) {
		const text = normalizeScreen(await session.text({ timeout: 15_000 }));
		if (looksIdle(text)) {
			if (previous !== undefined && text === previous) return text;
			previous = text;
		} else {
			previous = undefined;
		}
		await sleep(900);
	}
	let last = "";
	try {
		last = normalizeScreen(await session.text({ timeout: 5_000 }));
	} catch {
		// screen read failed — report the wait failure itself
	}
	throw new Error(
		`[idle] turn did not settle within ${timeoutMs}ms; last screen:\n${last}`,
	);
}

/** Async bounded condition poll (DB/files) — never blocks the PTY loop. */
async function waitForCondition<T>(
	probe: () => T | undefined | false,
	timeoutMs: number,
	label: string,
	intervalMs = 700,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let last: unknown;
	while (Date.now() < deadline) {
		let value: T | undefined | false;
		try {
			value = probe();
		} catch (error) {
			last = error;
			value = undefined;
		}
		if (value !== undefined && value !== false) return value;
		await sleep(intervalMs);
	}
	throw new Error(
		`[${label}] condition not met within ${timeoutMs}ms (last: ${String(last)})`,
	);
}

function saveEvidence(name: string, text: string): void {
	mkdirSync(EVIDENCE_DIR, { recursive: true });
	writeFileSync(path.join(EVIDENCE_DIR, name), text);
}

/**
 * Wait until the TUI is interactive: the prompt placeholder renders only
 * once the app is up, and an extra settle period guarantees keystrokes are
 * no longer swallowed (scenario B lost the head of its first prompt).
 */
async function waitForTuiReady(session: Session, label: string): Promise<void> {
	// Fresh launches render the HOME view ("What can I do for you?"), resumed
	// launches render the chat view ("Ask anything...") — both mean the input
	// is interactive.
	await waitForScreen(
		session,
		(t) => t.includes("Ask anything") || t.includes("What can I do for you"),
		60_000,
		`tui-ready-${label}`,
	);
	await sleep(1_500);
}

/** Open the /agents dialog and return its normalized screen text. */
async function openAgents(session: Session, label: string): Promise<string> {
	await typeConfirmed(session, "/agents", `agents-${label}`);
	await session.press("enter");
	const text = await waitForScreen(
		session,
		(t) => t.includes("Subagents"),
		UI_TIMEOUT_MS,
		`open-agents-${label}`,
	);
	saveEvidence(`agents-${label}.txt`, text);
	return text;
}

/**
 * Type into the TUI prompt and CONFIRM the full echo before submitting.
 *
 * Two failure modes observed live are addressed:
 * 1. Boot race: the first keystrokes after launch are swallowed or clipped
 *    at the head (scenario B lost the first 90 characters of its prompt).
 *    Verifying the COMPLETE compacted text in the screen tail proves every
 *    character arrived.
 * 2. History collision: a short needle (e.g. the last word) can match the
 *    restored chat history instead of the input (scenario A's resumed prompt
 *    never landed while its needle "else." matched turn 1). The full prompt
 *    never exists in history, so a full-text match can only be the input.
 *
 * Returns the compacted prompt text so submitPrompt can verify consumption.
 */
async function typeConfirmed(
	session: Session,
	text: string,
	label: string,
): Promise<string> {
	// The input row must be mounted before typing — keystrokes sent while it
	// is absent (during boot, or while a closed dialog re-mounts the chat) are
	// silently dropped (this is how scenario B originally lost its prompt).
	try {
		await waitForScreen(
			session,
			(t) => (t.match(/─{30,}/g) ?? []).length >= 2,
			12_000,
			`${label}-input-frame`,
		);
	} catch {
		saveEvidence(
			`${label}-no-input-frame.txt`,
			normalizeScreen(await session.text({ timeout: 5_000 }).catch(() => "")),
		);
		// Continue: the echo check below decides.
	}
	// The input box is a FIXED-height window that clips to the last ~5
	// rendered lines — for prompts longer than the window the head is simply
	// not on screen (verified live: a 499-char prompt echoed its tail only).
	// Verify the TAIL landed in the input region; full-text verification
	// happens after submit (chat echo / persisted transcript assertions).
	const wantTail = compact(text.slice(-110));
	let lastError: unknown;
	for (let attempt = 0; attempt < 3; attempt++) {
		if (attempt > 0) {
			await sleep(4_000);
			// Best-effort line clear (tuistory has no ctrl+u chord).
			try {
				await session.press(Array(60).fill("backspace"));
			} catch {
				// ignore — retype still verifies by echo
			}
		}
		await session.type(text);
		try {
			await waitForScreen(
				session,
				(t) => compact(inputRegionOf(t)).includes(wantTail),
				15_000,
				`${label}-echo-${attempt}`,
			);
			return wantTail;
		} catch (error) {
			lastError = error;
			// Full screen evidence of the failed echo — the sole clue when the
			// input row vanishes (observed in scenarios A/B/C).
			saveEvidence(
				`${label}-echo-fail-${attempt}.txt`,
				normalizeScreen(await session.text({ timeout: 5_000 }).catch(() => "")),
			);
		}
	}
	throw new Error(
		`[${label}] TUI never echoed the input tail after 3 attempts: ${String(
			lastError,
		)}`,
	);
}

/**
 * Type a chat prompt and submit it, verifying the text LEAVES the input row.
 * An enter that is swallowed by the TUI leaves the text in the input — retry
 * instead of silently waiting for a turn that never starts.
 */
async function submitPrompt(
	session: Session,
	text: string,
	label: string,
): Promise<void> {
	const want = await typeConfirmed(session, text, label);
	let lastError: unknown;
	for (let attempt = 0; attempt < 3; attempt++) {
		await session.press("enter");
		try {
			await waitForScreen(
				session,
				(t) => !compact(inputRegionOf(t)).includes(want),
				8_000,
				`${label}-submit-${attempt}`,
			);
			return;
		} catch (error) {
			lastError = error;
		}
	}
	throw new Error(
		`[${label}] prompt never left the input row after 3 enter presses: ${String(
			lastError,
		)}`,
	);
}

/**
 * Close the /agents dialog and VERIFY it closed — keystrokes typed while the
 * dialog is still open are routed to its key handler and silently dropped
 * (scenario A lost its resumed prompt that way).
 */
async function closeAgents(session: Session): Promise<void> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 3; attempt++) {
		await session.press("escape");
		try {
			await waitForScreen(
				session,
				(t) => !t.includes("Subagents"),
				6_000,
				`close-agents-${attempt}`,
			);
			await sleep(300);
			return;
		} catch (error) {
			lastError = error;
		}
	}
	throw new Error(`[close-agents] dialog did not close: ${String(lastError)}`);
}

/**
 * Walk the subagent list selection (up to one full cycle) until the detail
 * pane shows `needle`. Returns true when found. The detail pane only ever
 * renders the SELECTED row, so evidence for a specific agent requires
 * navigating to it. Saves each screen under `label-<i>` for the report.
 */
async function selectDetailShowing(
	session: Session,
	needle: string,
	label: string,
): Promise<boolean> {
	const want = compact(needle);
	let current = normalizeScreen(await session.text({ timeout: 10_000 }));
	if (compact(current).includes(want)) return true;
	for (let i = 0; i < 4; i++) {
		await session.press("down");
		await sleep(500);
		current = normalizeScreen(await session.text({ timeout: 10_000 }));
		saveEvidence(`${label}-${i}.txt`, current);
		if (compact(current).includes(want)) return true;
	}
	return false;
}

/** Resume an existing session through the `--resume` CLI flag (new process). */
function resumeArgs(sessionId: string): string[] {
	return ["--resume", sessionId, ...PROVIDER_ARGS];
}

function buildCliEnv(): Record<string, string | undefined> {
	return {
		HOME: HOME_DIR,
		CLINE_DIR: ACCEPTANCE_ROOT,
		CLINE_DATA_DIR: DATA_DIR,
		CLINE_DB_DATA_DIR: path.join(DATA_DIR, "db"),
		CLINE_SESSION_DATA_DIR: SESSIONS_DIR,
		CLINE_TEAM_DATA_DIR: path.join(DATA_DIR, "teams"),
		CLINE_PROVIDER_SETTINGS_PATH: path.join(
			DATA_DIR,
			"settings",
			"providers.json",
		),
		CLINE_GLOBAL_SETTINGS_PATH: path.join(
			DATA_DIR,
			"settings",
			"global-settings.json",
		),
		CLINE_HOOKS_LOG_PATH: path.join(DATA_DIR, "logs", "hooks.jsonl"),
		CLINE_HUB_DISCOVERY_PATH: path.join(
			DATA_DIR,
			"locks",
			"hub",
			"discovery.json",
		),
		CLINE_MCP_SETTINGS_PATH: path.join(
			DATA_DIR,
			"settings",
			"cline_mcp_settings.json",
		),
		CLINE_SESSION_BACKEND_MODE: "local",
		CLINE_HUB_PORT: "39771",
		CLINE_TELEMETRY_DISABLED: "1",
		CLINE_NO_AUTO_UPDATE: "1",
		CLINE_DISABLE_CLINE_PASS_NOTICE: "1",
		// The parent vitest process sets CI/VITEST; clear them so the spawned
		// CLI renders as a real interactive terminal.
		CI: undefined,
		VITEST: undefined,
		// Agent/daemon host environments can leak the hub-daemon personality
		// markers. An inherited CLINE_RUN_AS_HUB_DAEMON=1 makes the spawned CLI
		// claim the daemon personality (apps/cli/src/index.ts,
		// claimHubDaemonProcess) instead of the interactive one: it takes the
		// hub singleton lock, binds CLINE_HUB_PORT, and blocks in the daemon
		// keep-alive before the TUI ever renders — the suite hangs silently.
		// The connector/launcher markers have the same inheritance hazard (and
		// CLINE_CONNECTOR_CLI_LAUNCH would point connector spawns at whatever
		// checkout hosted the parent session), and CLINE_NO_INTERACTIVE would
		// suppress the TUI.
		CLINE_RUN_AS_HUB_DAEMON: undefined,
		CLINE_CONNECTOR_CLI_LAUNCH: undefined,
		CLINE_CONNECTOR_SUPERVISED: undefined,
		CLINE_CONNECTOR_STARTING_INSTANCE: undefined,
		CLINE_HUB_LAUNCHER_CLIENT: undefined,
		CLINE_HUB_LAUNCHER_VERSION: undefined,
		CLINE_HUB_LAUNCHER_TRANSPORT: undefined,
		CLINE_NO_INTERACTIVE: undefined,
	};
}

// The root run command has NO base-url flag (`-b` exists only on the `auth`
// subcommand), so the provider base URL must come from the persisted provider
// settings (providers.json), seeded once by configureProvider() below.
const PROVIDER_ARGS = [
	"-P",
	"openai-compatible",
	"-m",
	"general",
	"-k",
	"sk-1234567890",
	"--compaction",
	"kline",
];

/**
 * Start every suite run from a clean isolated tree: stale sessions, child
 * rows, hub locks and artifacts from previous runs would otherwise leak into
 * scenario assertions (this suite shares state ACROSS ordered tests, but only
 * within one run).
 */
function resetDataDir(): void {
	rmSync(ACCEPTANCE_ROOT, { recursive: true, force: true });
	rmSync(EVIDENCE_DIR, { recursive: true, force: true });
	for (const dir of [PROJECT_A, PROJECT_B, PROJECT_C, HOME_DIR, EVIDENCE_DIR]) {
		mkdirSync(dir, { recursive: true });
	}
	// M6: this suite validates the M3.1 context-preparation artifacts
	// (contextPackageId must survive restarts), so pin the context strategy
	// explicitly — the productive default is now `fork`, which deliberately
	// skips context preparation.
	const settingsPath = path.join(
		DATA_DIR,
		"settings",
		"global-settings.json",
	);
	mkdirSync(path.dirname(settingsPath), { recursive: true });
	writeFileSync(
		settingsPath,
		`${JSON.stringify({ contextStrategy: "package" }, null, 2)}\n`,
	);
}

beforeAll(resetDataDir);

/**
 * Configure the openai-compatible provider through the CLI's own `auth` quick
 * setup (non-interactive when -k/-m/-b are all provided): it writes
 * providers.json under the isolated CLINE_PROVIDER_SETTINGS_PATH, including
 * the LiteLLM base URL the root launch cannot pass on the command line.
 */
function configureProvider(): void {
	const result = spawnSync(
		"bun",
		[
			DIST_JS,
			"auth",
			"openai-compatible",
			"-k",
			"sk-1234567890",
			"-m",
			"general",
			"-b",
			"http://localhost:4000/v1",
		],
		{
			// tuistory merges process.env with buildCliEnv() for the PTY; mirror
			// that here so PATH etc. stay available for the auth invocation.
			env: { ...process.env, ...buildCliEnv() },
			encoding: "utf8",
			timeout: 60_000,
		},
	);
	expect(
		result.status,
		`auth quick setup failed (exit ${result.status}): ${result.stderr || result.stdout}`,
	).toBe(0);
}

beforeAll(configureProvider);

/**
 * Launch the real built CLI behind a PID-file wrapper so scenarios can
 * identify and (scenario C) SIGKILL the exact CLI process.
 */
async function launchCli(options?: {
	args?: string[];
	cwd?: string;
}): Promise<Session> {
	const cwd = options?.cwd ?? PROJECT_A;
	// Every caller passes PROVIDER_ARGS (which includes `--compaction
	// kline`: the M3.3 context-package pipeline only runs with the kline
	// strategy — the CLI default is "agentic").
	const args = options?.args ?? [];
	// Drop the previous run's pid file so a slow wrapper can never be mistaken
	// for the still-recorded predecessor.
	rmSync(PID_FILE, { force: true });
	// $$ is the wrapping shell's PID; exec replaces it with the CLI process,
	// so the recorded PID IS the CLI process.
	const wrapper = `echo $$ > ${PID_FILE}; exec bun ${DIST_JS} ${args.join(" ")}`;
	const session = await launchTerminal({
		command: "sh",
		args: ["-c", wrapper],
		cwd,
		env: buildCliEnv(),
		cols: 130,
		rows: 50,
		waitForDataTimeout: LAUNCH_TIMEOUT_MS,
	});
	sessions.push(session);
	await waitForTuiReady(session, `launch-${spawnedPids.length + 1}`);
	saveEvidence(
		`ready-${spawnedPids.length + 1}.txt`,
		normalizeScreen(await session.text({ timeout: 10_000 }).catch(() => "")),
	);
	const pid = cliPid();
	spawnedPids.push(pid);
	return session;
}

function cliPid(): number {
	return Number.parseInt(readFileSync(PID_FILE, "utf8").trim(), 10);
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	// Reap-aware: a zombie (state Z) counts as dead — its resources (ports,
	// files) are already released even though the PID lingers until reaped
	// (node-pty children are not reaped by vitest).
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const procState = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
		return procState !== "Z";
	} catch {
		return true;
	}
}

/** Bounded wait for a real process exit — every scenario turn-in point. */
async function awaitProcessExit(
	pid: number,
	timeoutMs = 20_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!processAlive(pid)) return;
		await sleep(300);
	}
	throw new Error(
		`process ${pid} still alive after ${timeoutMs}ms (real process exit required)`,
	);
}

async function quitCli(session: Session): Promise<void> {
	const pid = spawnedPids.at(-1);
	// Dismiss any open dialog first — /quit typed while a modal owns the
	// keyboard is swallowed (observed: scenario D quit with the error banner
	// and agents dialog state on screen never exited).
	for (let i = 0; i < 3; i++) {
		try {
			const t = normalizeScreen(await session.text({ timeout: 5_000 }));
			if (!t.includes("Subagents")) break;
		} catch {
			break;
		}
		await session.press("escape");
		await sleep(500);
	}
	// Verify the command is actually echoed before submitting.
	let echoed = false;
	for (let attempt = 0; attempt < 3 && !echoed; attempt++) {
		if (attempt > 0) await sleep(3_000);
		await session.type("/quit");
		try {
			await waitForScreen(
				session,
				(t) => t.includes("/quit"),
				8_000,
				`quit-echo-${attempt}`,
			);
			echoed = true;
		} catch {
			saveEvidence(
				`quit-echo-fail-${Date.now()}.txt`,
				normalizeScreen(await session.text({ timeout: 5_000 }).catch(() => "")),
			);
		}
	}
	await session.press("enter");
	// The graceful shutdown path flushes state and exits; wait for the REAL
	// exit so restarts never race a lingering predecessor.
	if (pid !== undefined && !(await exitedWithin(pid, 30_000))) {
		saveEvidence(
			`quit-exit-fail-${pid}.txt`,
			normalizeScreen(await session.text({ timeout: 5_000 }).catch(() => "")),
		);
		throw new Error(`process ${pid} still alive 30s after /quit`);
	}
	await sleep(500);
	session.close();
}

async function exitedWithin(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!processAlive(pid)) return true;
		await sleep(300);
	}
	return false;
}

// --- SQLite / artifact inspection ------------------------------------------

interface SessionRow {
	session_id: string;
	status: string;
	parent_session_id: string | null;
	parent_agent_id: string | null;
	agent_id: string | null;
	is_subagent: number;
	prompt: string | null;
	metadata_json: string | null;
	messages_path: string | null;
	started_at: string;
}

const ROW_COLS =
	"session_id, status, parent_session_id, parent_agent_id, agent_id, is_subagent, prompt, metadata_json, messages_path, started_at";

function openDb(): DatabaseSync {
	expect(existsSync(DB_PATH)).toBe(true);
	return new DatabaseSync(DB_PATH);
}

function childRowsOf(rootSessionId: string): SessionRow[] {
	const db = openDb();
	try {
		return db
			.prepare(
				`SELECT ${ROW_COLS} FROM sessions WHERE parent_session_id = ? ORDER BY started_at`,
			)
			.all(rootSessionId) as unknown as SessionRow[];
	} finally {
		db.close();
	}
}

function rootRow(sessionId: string): SessionRow {
	const db = openDb();
	try {
		const row = db
			.prepare(`SELECT ${ROW_COLS} FROM sessions WHERE session_id = ?`)
			.get(sessionId) as SessionRow | undefined;
		expect(
			row,
			`root session ${sessionId} must exist in sessions.db`,
		).toBeTruthy();
		return row as SessionRow;
	} finally {
		db.close();
	}
}

function metadataOf(row: SessionRow): Record<string, unknown> {
	if (!row.metadata_json) return {};
	try {
		return JSON.parse(row.metadata_json) as Record<string, unknown>;
	} catch {
		return { __corrupt: row.metadata_json };
	}
}

interface StoredMessagesFile {
	messages: Array<{ role?: string; content?: unknown }>;
}

function readMessagesFile(sessionId: string): StoredMessagesFile | undefined {
	const file = path.join(SESSIONS_DIR, sessionId, `${sessionId}.messages.json`);
	if (!existsSync(file)) return undefined;
	try {
		return JSON.parse(readFileSync(file, "utf8")) as StoredMessagesFile;
	} catch {
		return undefined;
	}
}

/** The newest non-subagent interactive CLI session (scenario root lookup). */
function newestRootSession(): SessionRow {
	const db = openDb();
	try {
		const row = db
			.prepare(
				`SELECT ${ROW_COLS} FROM sessions WHERE is_subagent = 0 AND interactive = 1 ORDER BY started_at DESC LIMIT 1`,
			)
			.get() as SessionRow | undefined;
		expect(row, "an interactive root session must exist").toBeTruthy();
		return row as SessionRow;
	} finally {
		db.close();
	}
}

/** Read a transcript file by its absolute messages_path (root or child). */
function readMessagesAt(
	messagesPath: string | null | undefined,
): Array<{ role?: string; content?: unknown }> | undefined {
	if (!messagesPath || !existsSync(messagesPath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(messagesPath, "utf8")) as {
			messages?: Array<{ role?: string; content?: unknown }>;
		};
		return parsed.messages;
	} catch {
		return undefined;
	}
}

function assistantText(
	messages: Array<{ role?: string; content?: unknown }> | undefined,
): string {
	if (!messages) return "";
	return messages
		.filter((m) => m.role === "assistant")
		.map((m) => JSON.stringify(m.content ?? ""))
		.join("\n");
}

/** Child transcript rows for one root session, oldest first. */
function childrenOf(rootSessionId: string): SessionRow[] {
	return childRowsOf(rootSessionId);
}

// --- Scenario state shared between the ordered tests ------------------------

const state: {
	aRootId?: string;
	aContextId?: string;
	aContextPkgId?: string;
	aWorkerId?: string;
	aWorkerPkgId?: string;
	aContextUsage?: Record<string, unknown>;
	aWorkerUsage?: Record<string, unknown>;
	bRootId?: string;
	bWorkerId?: string;
	cRootId?: string;
	cWorkerId?: string;
	/** PID of the process killed in scenario C (must be dead afterwards). */
	cKilledPid?: number;
	/** The green (first) CLI process, killed in scenario D. */
	dRootPid?: number;
	/** Green session (D1) and the corrupted isolated session (D2). */
	dRootId?: string;
} = {};

// ---------------------------------------------------------------------------
// Shared scenario helpers
// ---------------------------------------------------------------------------

function deepFindValue(obj: unknown, key: string): unknown {
	if (obj === null || typeof obj !== "object") return undefined;
	if (Array.isArray(obj)) {
		for (const item of obj) {
			const hit = deepFindValue(item, key);
			if (hit !== undefined) return hit;
		}
		return undefined;
	}
	for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
		if (k === key) return v;
		const hit = deepFindValue(v, key);
		if (hit !== undefined) return hit;
	}
	return undefined;
}

function deepFindString(obj: unknown, key: string): string | undefined {
	const value = deepFindValue(obj, key);
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function transcriptText(
	messages: Array<{ role?: string; content?: unknown }> | undefined,
): string {
	return JSON.stringify(messages ?? []);
}

/**
 * spawn_agent children use generated `agent_<uuid>` ids — identify them by
 * their persisted M3.3 role instead (metadata.subagentRole: context | worker).
 */
function childWithRole(
	rootId: string,
	role: "context" | "worker",
): SessionRow | undefined {
	return childrenOf(rootId).find(
		(row) => deepFindString(metadataOf(row), "subagentRole") === role,
	);
}

/**
 * The dialog lists `prompt.slice(0, 60)` per row — for subagent rows the
 * `prompt` column IS the delegated task (spawn_agent persists
 * `input.task` as prompt; team tasks persist the task message). Derive the
 * needle from the persisted row instead of hardcoding prompt text (the
 * context agent's task is generated by the preparation step, not by us).
 */
function taskSnippet(row: SessionRow | undefined, length = 50): string {
	return (row?.prompt ?? "").slice(0, length);
}

function isTerminalRow(row: SessionRow | undefined): row is SessionRow {
	return row !== undefined && !["running", "pending"].includes(row.status);
}

/** metadata.subagentUsage (mirror of subagent-restore) with usage fallback. */
function usageOf(row: SessionRow): unknown {
	const meta = metadataOf(row);
	return meta.subagentUsage ?? meta.usage;
}

async function isPortFree(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const server = net.createServer();
		server.once("error", () => resolve(false));
		server.once("listening", () => server.close(() => resolve(true)));
		server.listen(port, "127.0.0.1");
	});
}

/**
 * Shut down the isolated hub daemon spawned by this test tree (discovery file
 * lives under the test data dir — production hub state is never touched), so
 * the suite can prove its test port is released.
 */
async function shutdownTestHubDaemon(): Promise<void> {
	const discovery = path.join(DATA_DIR, "locks", "hub", "discovery.json");
	if (!existsSync(discovery)) return;
	try {
		const info = JSON.parse(readFileSync(discovery, "utf8")) as {
			pid?: number;
			processId?: number;
		};
		const pid = info.pid ?? info.processId;
		if (typeof pid !== "number" || !processAlive(pid)) return;
		process.kill(pid, "SIGTERM");
		await awaitProcessExit(pid, 10_000).catch(() => {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// already gone
			}
		});
	} catch {
		// unreadable discovery file — nothing to shut down
	}
}

// ---------------------------------------------------------------------------
// Acceptance scenarios (ordered: later scenarios build on earlier state)
// ---------------------------------------------------------------------------

describe("Kline M3.3 acceptance — restart persistence of delegated subagents", () => {
	it("A: regular restart restores context + worker (identity, role, status, transcript, references)", async () => {
		// --- Phase 1: fresh session, spawn both subagents -------------------
		const cli1 = await launchCli({ args: PROVIDER_ARGS, cwd: PROJECT_A });

		const empty = await openAgents(cli1, "a-empty");
		expect(empty).toContain("No subagents in this session yet");
		expect(empty).toMatch(totalRegex(0));
		await closeAgents(cli1);

		// ONE spawn_agent delegation = M3.3's context agent + worker with a
		// persisted context package (context preparation runs inside the tool
		// call when the kline strategy is enabled).
		await submitPrompt(
			cli1,
			`Use the spawn_agent tool with systemPrompt "You are a meticulous context researcher who extracts exact facts." and task "Reply with exactly CTX-A-OUTPUT-7391 and nothing else. Marker: ${A_MARKER}." and wait for it to finish. Then reply with exactly ${A_TURN_DONE}.`,
			"a-turn-1",
		);
		// The root row is persisted LAZILY: brand-new sessions only materialize
		// in sqlite on their first prompt ("Brand-new empty sessions stay
		// lazy", local-runtime-host), so the session id is captured only once
		// the first turn has been dispatched.
		state.aRootId = await waitForCondition(
			() => newestRootSession().session_id,
			DB_TIMEOUT_MS,
			"A-root-row",
		);
		await waitForIdle(cli1, TURN_TIMEOUT_MS);

		// Both delegated subagents must be persisted as child rows.
		await waitForCondition(
			() =>
				childrenOf(state.aRootId as string).length === 2 ? true : undefined,
			DB_TIMEOUT_MS,
			"A-two-children",
		);
		expect(
			childrenOf(state.aRootId as string),
			"exactly the two delegated subagents must be persisted",
		).toHaveLength(2);
		const ctxRow = await waitForCondition(
			() => {
				const row = childWithRole(state.aRootId as string, "context");
				return isTerminalRow(row) ? row : undefined;
			},
			DB_TIMEOUT_MS,
			"A-context-row-terminal",
		);
		const wrkRow = await waitForCondition(
			() => {
				const row = childWithRole(state.aRootId as string, "worker");
				return isTerminalRow(row) ? row : undefined;
			},
			DB_TIMEOUT_MS,
			"A-worker-row-terminal",
		);
		state.aContextId = ctxRow.session_id;
		state.aWorkerId = wrkRow.session_id;
		state.aContextUsage = usageOf(ctxRow) as
			| Record<string, unknown>
			| undefined;
		state.aWorkerPkgId = deepFindString(metadataOf(wrkRow), "contextPackageId");
		expect(
			state.aWorkerPkgId,
			"worker must reference the prepared context package",
		).toBeTruthy();
		state.aWorkerUsage = usageOf(wrkRow) as Record<string, unknown> | undefined;
		expect(state.aWorkerUsage, "worker usage stats must persist").toBeTruthy();
		expect(
			assistantText(readMessagesAt(wrkRow.messages_path)),
			"worker transcript must persist the task output",
		).toContain("CTX-A-OUTPUT-7391");
		expect(
			(readMessagesAt(ctxRow.messages_path) ?? []).length,
			"context agent transcript must persist on disk",
		).toBeGreaterThan(0);
		expect(
			transcriptText(readMessagesAt(rootRow(state.aRootId).messages_path)),
			"root transcript must persist the original prompt",
		).toContain(A_MARKER);
		expect(
			deepFindString(metadataOf(ctxRow), "subagentRole"),
			"context agent role must persist in metadata",
		).toBe("context");
		expect(
			deepFindString(metadataOf(wrkRow), "subagentRole"),
			"worker role must persist in metadata",
		).toBe("worker");

		// --- Phase 2: complete shutdown, restart via --resume ---------------
		await quitCli(cli1);
		const pid1 = spawnedPids.at(-1) as number;
		expect(processAlive(pid1), "CLI must be fully stopped before restart").toBe(
			false,
		);

		const cli2 = await launchCli({
			args: resumeArgs(state.aRootId),
			cwd: PROJECT_A,
		});
		const pid2 = spawnedPids.at(-1) as number;
		expect(pid2, "restart must be a NEW process").not.toBe(pid1);
		expect(
			await waitForCondition(
				() =>
					newestRootSession().session_id === state.aRootId
						? state.aRootId
						: undefined,
				DB_TIMEOUT_MS,
				"A-resumed-root",
			),
		).toBe(state.aRootId);

		// Both subagents must reappear in /agents. The restore runs
		// asynchronously at TUI mount — wait for the rows instead of racing them.
		await openAgents(cli2, "a-restored");
		const restored = await waitForScreen(
			cli2,
			(t) => totalRegex(2).test(t),
			UI_TIMEOUT_MS,
			"a-restored-rows",
		);
		saveEvidence("a-restored-screen.txt", restored);

		// Detail pane round-trip: BOTH restored agents must surface their role,
		// completed status, restored marker, iteration count and usage stats —
		// walked via the selection since only one detail renders at a time.
		const sawCtxSummary = await selectDetailShowing(
			cli2,
			"context · restored · done",
			"a-ctx-summary",
		);
		expect(
			sawCtxSummary,
			"context agent must restore as 'context · restored · done'",
		).toBe(true);
		const sawWrkSummary = await selectDetailShowing(
			cli2,
			"worker · restored · done",
			"a-wrk-summary",
		);
		expect(
			sawWrkSummary,
			"worker must restore as 'worker · restored · done'",
		).toBe(true);
		expect(
			normalizeScreen(await cli2.text({ timeout: 10_000 })),
			"usage stats line must be surfaced in the detail summary",
		).toContain("usage:");
		const sawWrkTranscript = await selectDetailShowing(
			cli2,
			"CTX-A-OUTPUT-7391",
			"a-wrk-transcript",
		);
		expect(
			sawWrkTranscript,
			"persisted worker transcript must be retrievable after restart",
		).toBe(true);
		saveEvidence(
			"a-restored-detail.txt",
			normalizeScreen(await cli2.text({ timeout: 10_000 })),
		);
		await closeAgents(cli2);

		// The resumed session must accept a new turn (original session, no fork).
		await submitPrompt(
			cli2,
			"Reply with exactly RESUMED-TURN-7391 and nothing else.",
			"a-resumed-turn",
		);
		const resumedScreen = await waitForIdle(cli2, TURN_TIMEOUT_MS);
		expect(
			compact(resumedScreen),
			"the resumed turn must render on screen",
		).toContain(compact("RESUMED-TURN-7391"));
		expect(
			newestRootSession().session_id,
			"--resume must continue the original session",
		).toBe(state.aRootId);
		expect(
			transcriptText(
				readMessagesAt(rootRow(state.aRootId as string).messages_path),
			),
		).toContain("RESUMED-TURN-7391");

		// Post-restart database state: identities, status, references, usage.
		const kids = childrenOf(state.aRootId as string);
		expect(kids).toHaveLength(2);
		const ctxAfter = childWithRole(
			state.aRootId as string,
			"context",
		) as SessionRow;
		expect(ctxAfter.status, "completed context agent status").toBe("completed");
		expect(
			deepFindString(metadataOf(ctxAfter), "subagentRole"),
			"context role must survive the restart",
		).toBe("context");
		const wrkAfter = childWithRole(
			state.aRootId as string,
			"worker",
		) as SessionRow;
		expect(wrkAfter.status, "completed worker status").toBe("completed");
		expect(
			deepFindString(metadataOf(wrkAfter), "contextPackageId"),
			"contextPackageId reference must survive the restart",
		).toBe(state.aWorkerPkgId);
		const usageAfter = usageOf(wrkAfter);
		expect(usageAfter, "usage stats must survive the restart").toBeTruthy();
		expect(JSON.stringify(usageAfter)).toMatch(/tokens|cost/i);
		expect(
			assistantText(readMessagesAt(wrkAfter.messages_path)),
			"complete worker transcript must survive the restart",
		).toContain("CTX-A-OUTPUT-7391");
		expect(
			(readMessagesAt(ctxAfter.messages_path) ?? []).length,
			"context transcript must survive the restart",
		).toBeGreaterThan(0);
		await quitCli(cli2);

		// --- Phase 3: the OTHER resume path — /resume inside the TUI --------
		// Fresh process, no --resume flag: the same session must come back
		// through the interactive history dialog, with the SAME two subagents
		// (third restore of the same data — must not duplicate).
		const cli3 = await launchCli({ args: PROVIDER_ARGS, cwd: PROJECT_A });
		await typeConfirmed(cli3, "/resume", "a3-resume-cmd");
		await cli3.press("enter");
		// History dialog: newest session (scenario A's) is pre-selected →
		// confirm with enter.
		await waitForScreen(
			cli3,
			(t) => t.includes("Enter to resume"),
			UI_TIMEOUT_MS,
			"A3-history-dialog",
		);
		await cli3.press("enter");
		// Resumed chat must come back (bounded, non-fatal if scrolled out).
		try {
			await waitForScreen(
				cli3,
				(t) => t.includes("RESUMED-TURN-7391"),
				15_000,
				"A3-resumed-chat",
			);
		} catch {
			// chat framing is best-effort — the /agents proof below is decisive
		}
		await openAgents(cli3, "a-via-slash-resume");
		const viaSlash = await waitForScreen(
			cli3,
			(t) => totalRegex(2).test(t),
			UI_TIMEOUT_MS,
			"a-via-slash-rows",
		);
		saveEvidence("a-via-slash-resume.txt", viaSlash);
		expect(
			viaSlash,
			"/resume must restore the same two subagents (both tasks listed)",
		).toContain("CTX-A-OUTPUT-7391");
		const aCtxSnippet = taskSnippet(
			childWithRole(state.aRootId as string, "context"),
		);
		expect(
			aCtxSnippet,
			"context agent task must be persisted for the UI assertion",
		).toBeTruthy();
		expect(
			viaSlash,
			"the context-preparation subagent must be listed",
		).toContain(aCtxSnippet);
		expect(viaSlash, "both subagents must be restored").toMatch(totalRegex(2));
		expect(viaSlash, "repeated restore must not duplicate agents").not.toMatch(
			totalRegex(4),
		);
		await closeAgents(cli3);
		await quitCli(cli3);
	});

	it("B: cancelled worker persists partially, is restorable, parent stays intact", async () => {
		// --- Phase 1: context agent + long-running worker --------------------
		// The spawn_agent worker first emits the evidence line, then keeps
		// working with PER-TICK short shell commands (each exits immediately —
		// no long-lived OS process that could outlive the CLI) until told to
		// stop, so it is verifiably RUNNING when we cancel it.
		const cli1 = await launchCli({ args: PROVIDER_ARGS, cwd: PROJECT_B });

		await submitPrompt(
			cli1,
			`Use the spawn_agent tool with systemPrompt "You are a precise, persistent worker who completes tasks step by step." and task "FIRST run a shell command that prints exactly ${B_WORKER_FULL} and exits. THEN keep working until you are explicitly told to stop: every second run a NEW shell command that exits immediately and whose text is unique each time — append the current epoch nanoseconds, e.g. echo B TICK $(date +%s%N). NEVER repeat an identical command with identical arguments (the runtime forbids that). Never stop on your own; only an explicit instruction from your parent may stop you. Marker: ${B_MARKER}." and wait for it. When finished reply with exactly ${B_TURN_DONE}.`,
			"b-turn-1",
		);
		// Root rows materialize lazily on the first prompt (see scenario A).
		state.bRootId = await waitForCondition(
			() => {
				const id = newestRootSession().session_id;
				return id !== state.aRootId ? id : undefined;
			},
			DB_TIMEOUT_MS,
			"B-root-row",
		);
		// NOTE: no waitForIdle here — the parent turn BLOCKS inside
		// spawn_agent while the worker keeps ticking; it only settles after
		// we cancel the worker below. All readiness checks are DB-based.
		await waitForCondition(
			() =>
				childrenOf(state.bRootId as string).length === 2 ? true : undefined,
			DB_TIMEOUT_MS,
			"B-two-children",
		);
		// Persisted DELEGATION activity: the parent's assistant round with the
		// spawn_agent tool_use must be on disk (child transcripts are only
		// written when a subagent ENDS, so the worker's own file is still a
		// skeleton while it runs — see scenario C).
		await waitForCondition(
			() => {
				const msgs = readMessagesAt(
					rootRow(state.bRootId as string).messages_path,
				);
				if (!msgs || msgs.length < 2) return undefined;
				const assistant = msgs.filter((m) => m.role === "assistant");
				return assistant.some((m) =>
					JSON.stringify(m.content ?? "").includes("spawn_agent"),
				)
					? true
					: undefined;
			},
			DB_TIMEOUT_MS,
			"B-delegation-persisted",
		);
		const wrkRow = await waitForCondition(
			() => childWithRole(state.bRootId as string, "worker"),
			DB_TIMEOUT_MS,
			"B-worker-row",
		);
		state.bWorkerId = wrkRow.session_id;

		// --- Cancel the running worker through the /agents dialog (`x`) ------
		const dialog = await openAgents(cli1, "b-select");
		expect(dialog).toMatch(totalRegex(2));
		// The summary line is per-selection: `worker · running …` only while
		// the worker row is selected (the context row shows `context · done`).
		const sawWrkDetail = await selectDetailShowing(
			cli1,
			"worker · running",
			"b-wrk-detail",
		);
		expect(
			sawWrkDetail,
			"worker detail (persisted task + transcript) must be reachable in /agents",
		).toBe(true);
		// LIVE activity proof: the selected worker's live transcript must show
		// an executed tool row (`[tool] …`). The prompt itself is not proof —
		// it is the first transcript entry by construction.
		const activity = await waitForScreen(
			cli1,
			(t) => t.includes("[tool]"),
			TURN_TIMEOUT_MS,
			"B-worker-tool-activity",
		);
		saveEvidence("b-worker-tool-activity.txt", activity);
		await cli1.press("x");
		const cancelScreen = await waitForScreen(
			cli1,
			(t) => t.includes("Cancelled ") && !t.includes("Could not cancel"),
			UI_TIMEOUT_MS,
			"B-cancel-feedback",
		);
		saveEvidence("b-cancel-feedback.txt", cancelScreen);
		await closeAgents(cli1);

		// The parent turn (blocked inside spawn_agent while the worker ran)
		// must settle after the worker abort — bounded, never infinite.
		await waitForIdle(cli1, TURN_TIMEOUT_MS);

		// Parent must NOT be aborted by the subagent cancellation.
		expect(
			rootRow(state.bRootId as string).status,
			"parent root must stay non-terminal after worker cancel",
		).toMatch(/idle|running|pending/);

		// Worker row terminal + partial transcript persisted BEFORE restart.
		const wrkCancelled = await waitForCondition(
			() => {
				const row = childWithRole(state.bRootId as string, "worker");
				return isTerminalRow(row) ? row : undefined;
			},
			DB_TIMEOUT_MS,
			"B-wrk-row-terminal",
		);
		expect(
			["cancelled", "failed", "interrupted"],
			`cancelled worker row status was "${wrkCancelled.status}"`,
		).toContain(wrkCancelled.status);
		const partialMsgs = readMessagesAt(wrkCancelled.messages_path);
		expect(
			partialMsgs,
			"the cancelled worker's partial transcript file must exist",
		).toBeTruthy();
		expect(
			(partialMsgs ?? []).length,
			"the partial transcript must carry real content beyond the skeleton",
		).toBeGreaterThanOrEqual(2);
		const partialBefore = transcriptText(partialMsgs);
		expect(
			partialBefore,
			"partial worker transcript must be persisted at cancel time",
		).toContain(B_WORKER_FULL);

		// --- Phase 2: restart and find the cancelled worker -------------------
		await quitCli(cli1);
		const cli2 = await launchCli({
			args: resumeArgs(state.bRootId),
			cwd: PROJECT_B,
		});
		// Restore runs asynchronously at TUI mount — wait for the rows.
		await openAgents(cli2, "b-restored");
		const restored = await waitForScreen(
			cli2,
			(t) => totalRegex(2).test(t),
			UI_TIMEOUT_MS,
			"b-restored-rows",
		);
		saveEvidence("b-restored.txt", restored);
		expect(
			restored,
			"the cancelled worker's task must be listed after restart",
		).toContain("WORKER-B-FULL");
		const bCtxSnippet = taskSnippet(
			childWithRole(state.bRootId as string, "context"),
		);
		expect(
			bCtxSnippet,
			"context agent task must be persisted for the UI assertion",
		).toBeTruthy();
		expect(restored, "the context subagent must still be listed").toContain(
			bCtxSnippet,
		);
		expect(
			restored,
			"cancelled worker must show a terminal (non-running) status",
		).toMatch(/cancelled|failed|interrupted/);

		// Parent is intact: root row was NOT aborted (abort/crash would be
		// failed|interrupted) and the session takes a new turn. After a
		// graceful pre-quit the row can read `completed` until the resumed
		// process activates it again.
		expect(
			rootRow(state.bRootId as string).status,
			"parent root must survive the restart without being aborted",
		).toMatch(/idle|running|pending|completed/);
		await closeAgents(cli2);
		await submitPrompt(
			cli2,
			"Reply with exactly PARENT-OK-B-4471 and nothing else.",
			"b-parent-turn",
		);
		const parentScreen = await waitForIdle(cli2, TURN_TIMEOUT_MS);
		expect(
			compact(parentScreen),
			"parent session must still execute turns (not aborted)",
		).toContain(compact("PARENT-OK-B-4471"));

		// Persisted partial transcript still readable after restart.
		const wrkAfter = childWithRole(state.bRootId as string, "worker") as
			| SessionRow
			| undefined;
		expect(wrkAfter, "worker row must exist after restart").toBeTruthy();
		expect(
			transcriptText(readMessagesAt((wrkAfter as SessionRow).messages_path)),
		).toContain(B_WORKER_FULL);
		await quitCli(cli2);
	});

	it("C: SIGKILL of only the test CLI process → worker restores as interrupted, persisted info retrievable", async () => {
		// --- Phase 1: context agent + long-running worker --------------------
		// ONE spawn_agent turn: context preparation + a worker that emits the
		// evidence line and then ticks with short per-tick shell commands (no
		// long-lived OS process — nothing may outlive the SIGKILL). The parent
		// turn stays ACTIVE while the worker runs; we SIGKILL mid-turn.
		const cli1 = await launchCli({ args: PROVIDER_ARGS, cwd: PROJECT_C });

		await submitPrompt(
			cli1,
			`Call EXACTLY ONE tool: spawn_agent — do NOT use team_spawn_teammate or team_run_task for this. Use spawn_agent with systemPrompt "You are a precise, persistent worker who completes tasks step by step." and task "FIRST run a shell command that prints exactly ${C_WORKER_FULL} and exits. THEN keep working until you are explicitly told to stop: every second run a NEW shell command that exits immediately and whose text is unique each time — append the current epoch nanoseconds, e.g. echo C TICK $(date +%s%N). NEVER repeat an identical command with identical arguments (the runtime forbids that). Never stop on your own; only an explicit instruction from your parent may stop you. Marker: ${C_MARKER}." and wait for it. When finished reply with exactly DONE-C.`,
			"c-turn-1",
		);
		// Root rows materialize lazily on the first prompt (see scenario A).
		state.cRootId = await waitForCondition(
			() => {
				const id = newestRootSession().session_id;
				return id !== state.bRootId ? id : undefined;
			},
			DB_TIMEOUT_MS,
			"C-root-row",
		);
		// Do NOT wait for turn idle — the parent turn runs until we kill it.
		await waitForCondition(
			() =>
				childrenOf(state.cRootId as string).length === 2 ? true : undefined,
			DB_TIMEOUT_MS,
			"C-two-children",
		);
		await waitForCondition(
			() => {
				const row = childWithRole(state.cRootId as string, "context");
				return isTerminalRow(row) ? row : undefined;
			},
			DB_TIMEOUT_MS,
			"C-context-row-terminal",
		);

		// Evidence of PERSISTED activity before the kill: the parent's
		// spawn_agent tool_use round is on disk. The worker's own transcript
		// is intentionally still a skeleton — child messages are persisted
		// when the subagent ENDS, and this scenario kills it mid-run.
		await waitForCondition(
			() => {
				const msgs = readMessagesAt(
					rootRow(state.cRootId as string).messages_path,
				);
				if (!msgs || msgs.length < 2) return undefined;
				return msgs.some(
					(m) =>
						m.role === "assistant" &&
						JSON.stringify(m.content ?? "").includes("spawn_agent"),
				)
					? true
					: undefined;
			},
			DB_TIMEOUT_MS,
			"C-persisted-activity",
		);
		const wrkRow = await waitForCondition(
			() => childWithRole(state.cRootId as string, "worker"),
			DB_TIMEOUT_MS,
			"C-worker-row",
		);
		state.cWorkerId = wrkRow.session_id;

		// --- Kill EXACTLY this test's CLI process (and nothing else) ---------
		state.cKilledPid = spawnedPids.at(-1) as number;
		process.kill(state.cKilledPid, "SIGKILL");
		await awaitProcessExit(state.cKilledPid, 15_000);
		expect(processAlive(state.cKilledPid)).toBe(false);
		cli1.close();
		expect(
			rootRow(state.cRootId as string).session_id,
			"persisted root must still exist after the crash",
		).toBe(state.cRootId);

		// --- Phase 2: restart onto the crashed session -----------------------
		const cli2 = await launchCli({
			args: resumeArgs(state.cRootId),
			cwd: PROJECT_C,
		});
		// Restore runs asynchronously at TUI mount — wait for the rows.
		await openAgents(cli2, "c-restored");
		const restored = await waitForScreen(
			cli2,
			(t) => totalRegex(2).test(t),
			UI_TIMEOUT_MS,
			"c-restored-rows",
		);
		saveEvidence("c-restored.txt", restored);
		const cWrkSnippet = taskSnippet(wrkRow);
		expect(
			cWrkSnippet,
			"worker task must be persisted for the UI assertion",
		).toBeTruthy();
		expect(restored, "the killed worker must be listed").toContain(cWrkSnippet);
		const cCtxSnippet = taskSnippet(
			childWithRole(state.cRootId as string, "context"),
		);
		expect(cCtxSnippet, "context task must be persisted").toBeTruthy();
		expect(restored, "the context subagent must be listed").toContain(
			cCtxSnippet,
		);
		expect(restored, "the killed worker must appear as interrupted").toContain(
			"interrupted",
		);
		// Persisted information must remain retrievable: select the WORKER via
		// its restored summary (role · restored · interrupted — the spec's
		// required state after an unexpected process death).
		const sawWrkDetail = await selectDetailShowing(
			cli2,
			"worker · restored · interrupted",
			"c-wrk-summary",
		);
		expect(
			sawWrkDetail,
			"the killed worker must appear as 'worker · restored · interrupted'",
		).toBe(true);
		const cWrkAfter = childWithRole(
			state.cRootId as string,
			"worker",
		) as SessionRow;
		expect(
			cWrkAfter.prompt ?? "",
			"the worker's task must remain retrievable from its persisted row",
		).toContain(C_WORKER_FULL);
		expect(
			metadataOf(cWrkAfter).terminal_marker,
			"the crash must be recorded via the stale-process reconciler marker",
		).toBeTruthy();
		// The CONTEXT agent finished before the kill — its transcript was
		// persisted at end-of-run and must still render after the crash.
		const sawCtxDetail = await selectDetailShowing(
			cli2,
			"context · restored · done",
			"c-ctx-summary",
		);
		expect(
			sawCtxDetail,
			"the completed context agent must restore as 'context · restored · done'",
		).toBe(true);
		expect(
			compact(normalizeScreen(await cli2.text({ timeout: 10_000 }))),
			"the context agent's restored transcript banner must render",
		).toContain(compact("restored transcript (from persisted"));
		saveEvidence(
			"c-restored-detail.txt",
			normalizeScreen(await cli2.text({ timeout: 10_000 })),
		);
		await closeAgents(cli2);
		expect(
			transcriptText(
				readMessagesAt(rootRow(state.cRootId as string).messages_path),
			),
			"root transcript marker must remain retrievable after the crash",
		).toContain(C_MARKER);
		expect(
			readMessagesAt(cWrkAfter.messages_path),
			"the worker's persisted messages record must still exist",
		).toBeTruthy();
		const cCtxAfter = childWithRole(state.cRootId as string, "context");
		expect(
			cCtxAfter,
			"the context row must still exist after the crash",
		).toBeTruthy();
		expect(
			(readMessagesAt(cCtxAfter?.messages_path) ?? []).length,
			"the context agent's full transcript must persist across the crash",
		).toBeGreaterThan(1);
		await quitCli(cli2);
	});

	it("D: corrupted isolated session data is recognized; intact subagents still restore; sessions stay isolated", async () => {
		// --- Green process: session D1 with a context subagent ---------------
		const cliGreen = await launchCli({ args: PROVIDER_ARGS, cwd: PROJECT_A });
		state.dRootPid = spawnedPids.at(-1) as number;
		await submitPrompt(
			cliGreen,
			`Use the spawn_agent tool with systemPrompt "You are a meticulous context researcher." and task "Reply with exactly CTX-D-OUTPUT-5550 and nothing else." and wait for it. When finished reply with exactly DONE-D.`,
			"d1-turn",
		);
		// Root rows materialize lazily on the first prompt (see scenario A).
		state.dRootId = await waitForCondition(
			() => {
				const id = newestRootSession().session_id;
				return id !== state.cRootId ? id : undefined;
			},
			DB_TIMEOUT_MS,
			"D-root-1",
		);
		await waitForIdle(cliGreen, TURN_TIMEOUT_MS);
		await waitForCondition(
			() => {
				const row = childWithRole(state.dRootId as string, "context");
				return isTerminalRow(row) ? row : undefined;
			},
			DB_TIMEOUT_MS,
			"D-context-row-terminal",
		);

		// Unexpected crash of the green process (no graceful shutdown).
		process.kill(state.dRootPid, "SIGKILL");
		await awaitProcessExit(state.dRootPid, 15_000);
		cliGreen.close();

		// --- Red process: a second, ISOLATED session whose data gets corrupt --
		const cliRed = await launchCli({ args: PROVIDER_ARGS, cwd: PROJECT_A });
		const redPid = spawnedPids.at(-1) as number;
		await submitPrompt(
			cliRed,
			"Remember this token: D2-KEEP-9911. Reply with exactly OK-D2.",
			"d2-turn",
		);
		// Root rows materialize lazily on the first prompt (see scenario A).
		const dRoot2 = await waitForCondition(
			() => {
				const id = newestRootSession().session_id;
				return id !== state.dRootId ? id : undefined;
			},
			DB_TIMEOUT_MS,
			"D-root-2",
		);
		await waitForIdle(cliRed, TURN_TIMEOUT_MS);
		const d2Row = rootRow(dRoot2);
		expect(
			transcriptText(readMessagesAt(d2Row.messages_path)),
			"D2 transcript must exist before corruption",
		).toContain("D2-KEEP-9911");

		// Corrupt EXACTLY this one isolated record (nothing else).
		const d2MsgPath = path.join(
			SESSIONS_DIR,
			dRoot2,
			`${dRoot2}.messages.json`,
		);
		writeFileSync(d2MsgPath, "{{{ definitely-not-json #corrupt", "utf8");
		expect(
			readMessagesFile(dRoot2),
			"the corrupted record must be detectable as unreadable",
		).toBeUndefined();

		// Restart directly onto the corrupted session.
		process.kill(redPid, "SIGKILL");
		await awaitProcessExit(redPid, 15_000);
		cliRed.close();

		const cliRec = await launchCli({
			args: resumeArgs(dRoot2),
			cwd: PROJECT_A,
		});
		const recPid = spawnedPids.at(-1) as number;
		await sleep(5_000);
		expect(
			processAlive(recPid),
			"recovery process must stay alive after resuming a corrupted record",
		).toBe(true);

		// The error must be surfaced (bounded): a corrupt record may not be
		// silently presented as healthy history.
		let recoveryScreen: string;
		try {
			recoveryScreen = await waitForScreen(
				cliRec,
				// Matched against the compacted screen: error entries wrap, so
				// "ailed to load" can only be found whitespace-insensitively.
				(t) => /rror|orrupt|nvalid|nparse|ailedtoload|failed/i.test(compact(t)),
				45_000,
				"D-error-surfaced",
			);
		} catch (error) {
			recoveryScreen = await cliRec
				.text({ timeout: 10_000 })
				.then((t) => normalizeScreen(t))
				.catch(() => "");
			saveEvidence("d-recovery-screen.txt", recoveryScreen);
			throw error;
		}
		saveEvidence("d-recovery-screen.txt", recoveryScreen);

		// Session isolation: the corrupted session D2 has NO subagents of its
		// own — and none of the other sessions' agents may leak into it.
		const d2Agents = await openAgents(cliRec, "d-corrupt-session");
		saveEvidence("d-corrupt-session-agents.txt", d2Agents);
		expect(d2Agents).toMatch(totalRegex(0));
		expect(d2Agents, "scenario A worker must not leak into D2").not.toContain(
			"CTX-A-OUTPUT-7391",
		);
		expect(
			d2Agents,
			"scenario D1 subagents must not leak into D2",
		).not.toContain("CTX-D-OUTPUT-5550");
		await closeAgents(cliRec);
		await quitCli(cliRec);

		// --- The intact sibling session D1 must still fully restore ----------
		const cliD1 = await launchCli({
			args: resumeArgs(state.dRootId as string),
			cwd: PROJECT_A,
		});
		// Restore runs asynchronously at TUI mount — wait for the rows.
		await openAgents(cliD1, "d-intact-sibling");
		const d1Agents = await waitForScreen(
			cliD1,
			(t) => totalRegex(2).test(t),
			UI_TIMEOUT_MS,
			"d-intact-rows",
		);
		saveEvidence("d-intact-sibling-agents.txt", d1Agents);
		const d1CtxSnippet = taskSnippet(
			childWithRole(state.dRootId as string, "context"),
		);
		expect(
			d1CtxSnippet,
			"D1 context agent task must be persisted for the UI assertion",
		).toBeTruthy();
		expect(d1Agents, "intact subagent must still restore").toContain(
			d1CtxSnippet,
		);
		expect(d1Agents, "D1 worker must still restore").toContain(
			"CTX-D-OUTPUT-5550",
		);
		expect(d1Agents, "scenario A must not leak into D1").not.toContain(
			"CTX-A-OUTPUT-7391",
		);
		// Transcript retrievability: select the WORKER via its restored
		// summary and verify the persisted output is rendered; then verify the
		// context agent's summary.
		expect(
			await selectDetailShowing(
				cliD1,
				"worker · restored · done",
				"d-wrk-summary",
			),
			"intact worker must restore as 'worker · restored · done'",
		).toBe(true);
		expect(
			normalizeScreen(await cliD1.text({ timeout: 10_000 })),
			"intact subagent transcript must be retrievable after corruption recovery",
		).toContain("CTX-D-OUTPUT-5550");
		expect(
			await selectDetailShowing(
				cliD1,
				"context · restored · done",
				"d-ctx-summary",
			),
			"intact context agent must restore as 'context · restored · done'",
		).toBe(true);
		await closeAgents(cliD1);
		await quitCli(cliD1);
	});

	// -------------------------------------------------------------------------
	// Teardown: no orphaned processes may survive a scenario (a failed test
	// must not leak a live CLI into the next one).
	// -------------------------------------------------------------------------

	afterEach(() => {
		for (const pid of spawnedPids) {
			if (processAlive(pid)) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
		for (const session of sessions) {
			try {
				session.close();
			} catch {
				// already closed
			}
		}
	});

	afterAll(async () => {
		// Write the evidence summary used by the acceptance report.
		mkdirSync(EVIDENCE_DIR, { recursive: true });
		writeFileSync(
			path.join(EVIDENCE_DIR, "summary.json"),
			JSON.stringify(
				{
					state,
					spawnedPids,
					alivePidsAtEnd: spawnedPids.filter((pid) => processAlive(pid)),
					restarts: spawnedPids.length,
				},
				null,
				2,
			),
		);

		// No orphaned CLI processes may remain. Re-kill and poll briefly:
		// a process killed in afterEach can still be mid-teardown (or a
		// not-yet-reaped zombie) when this check runs milliseconds later.
		for (let attempt = 0; attempt < 10; attempt++) {
			const aliveNow = spawnedPids.filter((pid) => processAlive(pid));
			if (aliveNow.length === 0) break;
			for (const pid of aliveNow) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// already gone / zombie
				}
			}
			await sleep(500);
		}
		const alive = spawnedPids.filter((pid) => processAlive(pid));
		expect(alive, `orphaned CLI processes remain: ${alive.join(", ")}`).toEqual(
			[],
		);

		// The isolated hub daemon must be gone and the test port released.
		await shutdownTestHubDaemon();
		await sleep(1_000);
		const free = await isPortFree(HUB_PORT);
		expect(
			free,
			`test port ${HUB_PORT} is still occupied after the suite`,
		).toBe(true);
	});
});
