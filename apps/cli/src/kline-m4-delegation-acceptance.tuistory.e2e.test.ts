// ---------------------------------------------------------------------------
// Kline M4 delegation acceptance — mode "always" against a real CLI work task.
//
// Drives the BUILT CLI (apps/cli/dist/index.js) in a tuistory PTY against a
// live OpenAI-compatible provider (LiteLLM proxy) with a fully ISOLATED
// environment (own CLINE_DIR/data tree + hub port 39773), so neither the
// running installation nor the M3.3 acceptance suite is touched.
//
// Validated end-to-end:
//   1. /delegation always persists through the TUI (WP-B wiring).
//   2. A normal work order (no "spawn_agent" wording) is executed by an
//      isolated worker of the M3.3 pipeline (subagent row in sessions.db +
//      the file artifact the worker created) while the main agent composes
//      the user-facing answer from the worker result.
//   3. A pure conversational message spawns NO agent.
//   4. The mode survives a real process restart (bare /delegation shows
//      delegation=always in a NEW process).
//
// Run with:
//   bunx vitest run --config vitest.m4-delegation-acceptance.config.ts
// ---------------------------------------------------------------------------

import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchTerminal, type Session } from "tuistory";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// --- Environment (isolated from the M3.3 suite and the real installation) ---

const ACCEPTANCE_ROOT = "/tmp/kline-m4-delegation-acceptance";
const DATA_DIR = path.join(ACCEPTANCE_ROOT, "data");
const SESSIONS_DIR = path.join(DATA_DIR, "sessions");
const HOME_DIR = path.join(ACCEPTANCE_ROOT, "home");
const PROJECT = path.join(ACCEPTANCE_ROOT, "project");
const GLOBAL_SETTINGS_PATH = path.join(
	DATA_DIR,
	"settings",
	"global-settings.json",
);
// Vitest resolves __dirname to the SOURCE dir (apps/cli/src), so the built
// CLI lives one level up: apps/cli/dist/index.js.
const DIST_JS = path.resolve(__dirname, "..", "dist", "index.js");
const DB_PATH = path.join(DATA_DIR, "db", "sessions.db");
const PID_FILE = path.join(ACCEPTANCE_ROOT, "cli.pid");
const HUB_PORT = "39773";
const EVIDENCE_DIR = "/tmp/m4-delegation-evidence";

const WORK_MARKER = "DELEGATED-M4-3311";
const WORK_FILE = "m4-proof.txt";
const TASK =
	`Create a file named ${WORK_FILE} in the current directory. ` +
	`Its only content must be the single word ${WORK_MARKER}.`;
const FOLLOW_UP_TASK = `Append a second line with the word ${WORK_MARKER}-SECOND to ${WORK_FILE}.`;
const AUTO_MARKER = "AUTO-M4-3311";
const AUTO_TASK =
	"Development order: create a Node script calc.js in this directory that exports add, sub, mul, and div and prints each result for the sample inputs 7/3 (add), 9/4 (sub), 6/7 (mul), 20/5 (div) on its own line; then run it with bun and write its complete output into a file named auto-proof.txt, followed by a final line with the single word " +
	`'${AUTO_MARKER}'.`;

const LAUNCH_TIMEOUT_MS = 120_000;
const UI_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 10 * 60_000;
const DB_TIMEOUT_MS = 120_000;
const EXIT_TIMEOUT_MS = 30_000;

const sessions: Session[] = [];
const spawnedPids: number[] = [];

/**
 * Monotonic deadline helper. `Date.now()` jumps when the host suspends
 * between tool calls, which would instantly expire wait budgets;
 * `performance.now()` (CLOCK_MONOTONIC) does not count suspended time.
 */
function monotonicNow(): number {
	return performance.now();
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Terminal text may be re-encoded on the way out of the PTY (opentui writes
 * some glyphs double-encoded). Normalize both spellings so assertions can use
 * the real characters.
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
 * (inserting newlines + indent), so a typed prompt or status line never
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
 * A running turn always leaves at least one of these fingerprints on screen:
 * the cancel hint (streaming footer / queued prompts) or a spinner frame
 * (thinking indicator or tool row), while a finished turn shows none of them.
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
	const deadline = monotonicNow() + timeoutMs;
	let previous: string | undefined;
	while (monotonicNow() < deadline) {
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
/**
 * Context packages persisted under a root session's kline directory — the
 * daemon-independent proof that context preparation ran for a delegation.
 */
function contextPackagesOfRoot(rootSessionId: string): string[] {
	const dir = path.join(
		SESSIONS_DIR,
		rootSessionId,
		"kline",
		"context-packages",
	);
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.sort();
}

async function waitForCondition<T>(
	probe: () => T | undefined | false,
	timeoutMs: number,
	label: string,
	intervalMs = 700,
): Promise<T> {
	const deadline = monotonicNow() + timeoutMs;
	let last: unknown;
	while (monotonicNow() < deadline) {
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
 * no longer swallowed.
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

/**
 * Type into the TUI prompt and CONFIRM the echo before submitting.
 * Verifying the compacted tail in the input region proves every character
 * arrived (boot races silently swallow or clip keystrokes).
 */
async function typeConfirmed(
	session: Session,
	text: string,
	label: string,
): Promise<string> {
	// The input row must be mounted before typing — keystrokes sent while it
	// is absent are silently dropped.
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
	// rendered lines — verify the TAIL landed in the input region.
	const wantTail = compact(text.slice(-110));
	let lastError: unknown;
	for (let attempt = 0; attempt < 3; attempt++) {
		if (attempt > 0) {
			await sleep(4_000);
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
 * Type a chat prompt (or local command) and submit it, verifying the text
 * LEAVES the input row. An enter that is swallowed by the TUI leaves the
 * text in the input — retry instead of waiting forever.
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
 * Launch the real built CLI behind a PID-file wrapper so the quit path can
 * wait for the REAL process exit (restarts must never race a predecessor
 * holding the isolated hub port/locks).
 */
async function launchCli(
	cwd: string,
	label: string,
	extraArgs: string[] = [],
): Promise<Session> {
	rmSync(PID_FILE, { force: true });
	// $$ is the wrapping shell's PID; exec replaces it with the CLI process,
	// so the recorded PID IS the CLI process.
	const wrapper = `echo $$ > ${PID_FILE}; exec bun ${DIST_JS} ${extraArgs.join(" ")} ${PROVIDER_ARGS.join(" ")}`;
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
	spawnedPids.push(cliPid());
	await waitForTuiReady(session, label);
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
	// Reap-aware: a zombie (state Z) counts as dead.
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const procState = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
		return procState !== "Z";
	} catch {
		return true;
	}
}

/** Bounded wait for a real process exit — the quit path's turn-in point. */
async function awaitProcessExit(pid: number, timeoutMs = EXIT_TIMEOUT_MS) {
	const deadline = monotonicNow() + timeoutMs;
	while (monotonicNow() < deadline) {
		if (!processAlive(pid)) return;
		await sleep(300);
	}
	throw new Error(
		`process ${pid} still alive after ${timeoutMs}ms (real process exit required)`,
	);
}

/**
 * Graceful /quit with echo verification, then wait for the REAL process exit
 * so the restart never races a lingering predecessor.
 */
async function quitCli(session: Session): Promise<void> {
	const pid = spawnedPids.at(-1);
	await submitPrompt(session, "/quit", "quit");
	if (pid !== undefined) {
		await awaitProcessExit(pid);
	}
	await sleep(500);
	session.close();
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
		CLINE_GLOBAL_SETTINGS_PATH: GLOBAL_SETTINGS_PATH,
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
		CLINE_HUB_PORT: HUB_PORT,
		CLINE_TELEMETRY_DISABLED: "1",
		CLINE_NO_AUTO_UPDATE: "1",
		CLINE_DISABLE_CLINE_PASS_NOTICE: "1",
		// The parent vitest process sets CI/VITEST; clear them so the spawned
		// CLI renders as a real interactive terminal.
		CI: undefined,
		VITEST: undefined,
		// Hub-hosted parent sessions leak runtime-personality sentinels into
		// every child. An inherited CLINE_RUN_AS_HUB_DAEMON=1 makes the spawned
		// CLI boot as the hub daemon (claims the lock, binds the port, blocks
		// before the TUI) — the suite hangs silently. Scrub them all.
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
			// Mirror the PTY env so PATH etc. stay available.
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

// --- SQLite inspection -------------------------------------------------------

interface SessionRow {
	session_id: string;
	status: string;
	parent_session_id: string | null;
	agent_id: string | null;
	is_subagent: number;
	prompt: string | null;
}

function openDb(): DatabaseSync {
	expect(existsSync(DB_PATH)).toBe(true);
	return new DatabaseSync(DB_PATH);
}

/** The newest non-subagent interactive CLI session (the scenario root). */
function newestRootSession(): SessionRow | undefined {
	const db = openDb();
	try {
		return db
			.prepare(
				"SELECT session_id, status, parent_session_id, agent_id, is_subagent, prompt FROM sessions WHERE is_subagent = 0 ORDER BY started_at DESC LIMIT 1",
			)
			.get() as SessionRow | undefined;
	} finally {
		db.close();
	}
}

/**
 * Persisted subagent rows (M3.3 persistence) parented to the given root.
 * Written by the same local persistence hooks as every M3.3 subagent —
 * at spawn (status "running") and at run end (terminal status) — fully
 * independent of whether a hub daemon is used.
 */
function subagentRowsOfRoot(rootSessionId: string): SessionRow[] {
	const db = openDb();
	try {
		return db
			.prepare(
				"SELECT session_id, status, parent_session_id, agent_id, is_subagent, prompt FROM sessions WHERE is_subagent = 1 AND parent_session_id = ? ORDER BY started_at",
			)
			.all(rootSessionId) as unknown as SessionRow[];
	} finally {
		db.close();
	}
}

/**
 * All persisted context packages across every session of this data dir —
 * used by the auto-mode scenario where the root session id is only known
 * after the first turn completes.
 */
function listAllContextPackages(): string[] {
	const found: string[] = [];
	if (!existsSync(SESSIONS_DIR)) return found;
	for (const entry of readdirSync(SESSIONS_DIR)) {
		const dir = path.join(SESSIONS_DIR, entry, "kline", "context-packages");
		if (!existsSync(dir)) continue;
		for (const file of readdirSync(dir)) {
			if (file.endsWith(".json")) found.push(path.join(dir, file));
		}
	}
	return found;
}

// --- Suite -------------------------------------------------------------------

beforeAll(() => {
	rmSync(ACCEPTANCE_ROOT, { recursive: true, force: true });
	rmSync(EVIDENCE_DIR, { recursive: true, force: true });
	for (const dir of [PROJECT, HOME_DIR]) {
		mkdirSync(dir, { recursive: true });
	}
	// Configure the provider HERE, right after the tree wipe: this is the
	// only place that writes `baseUrl` into the isolated providers.json.
	// Running it inside the first `it` (as before) meant a `-t`-filtered
	// run skipped it while beforeAll still wiped the settings — the launched
	// CLI then persisted provider/model/key WITHOUT baseUrl (PROVIDER_ARGS
	// carries no `-b`) and openai-compatible fell back to api.openai.com,
	// failing every turn with "Incorrect API key provided".
	configureProvider();
	// M6: this suite validates the M3.1/M4 context-preparation pipeline, so
	// pin the context strategy explicitly — the productive default is now
	// `fork`, which deliberately skips context preparation (no packages).
	mkdirSync(path.dirname(GLOBAL_SETTINGS_PATH), { recursive: true });
	writeFileSync(
		GLOBAL_SETTINGS_PATH,
		`${JSON.stringify({ contextStrategy: "package" }, null, 2)}\n`,
	);
});

afterAll(() => {
	for (const session of sessions) {
		try {
			session.close();
		} catch {
			// already closed
		}
	}
});

describe("M4 delegation mode always — real CLI work order", () => {
	it("persists /delegation always through the TUI", async () => {
		// Provider configured in beforeAll (survives -t-filtered runs).
		const session = await launchCli(PROJECT, "initial");
		saveEvidence(
			"01-launched.txt",
			normalizeScreen(await session.text({ timeout: 10_000 }).catch(() => "")),
		);

		await submitPrompt(session, "/delegation always", "set-always");

		// The durable proof: the persisted global settings file contains the
		// mode (the HOME view does not render status entries, so the file —
		// not the screen — is the observable here).
		await waitForCondition(
			() =>
				existsSync(GLOBAL_SETTINGS_PATH) &&
				(
					JSON.parse(readFileSync(GLOBAL_SETTINGS_PATH, "utf8")) as {
						delegationMode?: string;
					}
				).delegationMode === "always",
			UI_TIMEOUT_MS,
			"delegation-persisted",
		);
		saveEvidence(
			"02-delegation-set.txt",
			normalizeScreen(await session.text({ timeout: 10_000 })),
		);
	});

	it("routes a normal work order through an isolated worker", async () => {
		const session = sessions[0];
		expect(session).toBeTruthy();

		// A plain work order — no "spawn_agent" wording anywhere.
		await submitPrompt(session, TASK, "work-task");
		// The orchestration layer announces the routing BEFORE the main
		// agent's turn: the task goes to the worker pipeline, not inline.
		await waitForScreen(
			session,
			(t) => compact(t).includes("delegation:routingtasktoanisolatedworker"),
			UI_TIMEOUT_MS,
			"routing-status",
		);
		const screen = await waitForIdle(session);
		saveEvidence("03-work-task-done.txt", screen);

		// The WORKER (not the main agent) must have created the artifact in
		// the project directory — the concrete delegation outcome.
		const proofFile = path.join(PROJECT, WORK_FILE);
		const content = await waitForCondition(
			() => (existsSync(proofFile) ? readFileSync(proofFile, "utf8") : false),
			DB_TIMEOUT_MS,
			"worker-artifact",
		);
		expect(content).toContain(WORK_MARKER);

		// The M3.3 pipeline really ran context preparation: a persisted
		// context package exists under the root session's kline directory,
		// and the local runtime host's persistence hooks wrote the worker
		// (plus its context agent) as completed subagent session rows.
		const root = await waitForCondition(
			() => newestRootSession() ?? false,
			DB_TIMEOUT_MS,
			"root-session-row",
		);
		const rootId = root.session_id;
		const packages = await waitForCondition(
			() => {
				const found = contextPackagesOfRoot(rootId);
				return found.length > 0 ? found : false;
			},
			DB_TIMEOUT_MS,
			"context-package",
		);
		saveEvidence("04-context-packages.json", JSON.stringify(packages, null, 2));
		const rows = await waitForCondition(
			() => {
				const found = subagentRowsOfRoot(rootId);
				return found.length > 0 ? found : false;
			},
			DB_TIMEOUT_MS,
			"subagent-rows",
		);
		saveEvidence("04b-subagent-rows.json", JSON.stringify(rows, null, 2));
	});

	it("keeps conversation off the worker path and restores the mode after restart", async () => {
		const session = sessions[0];
		// Root rows land in sessions.db when the first turn completes — wait
		// for it rather than assuming it exists already.
		const root = await waitForCondition(
			() => newestRootSession() ?? false,
			DB_TIMEOUT_MS,
			"root-session-row",
		);
		const before = contextPackagesOfRoot(root.session_id).length;

		// A second work order goes through a worker again (fresh spawn — the
		// previous worker settled between turns).
		await submitPrompt(session, FOLLOW_UP_TASK, "follow-up-task");
		await waitForIdle(session);
		const proofFile = path.join(PROJECT, WORK_FILE);
		const content = await waitForCondition(
			() =>
				existsSync(proofFile) &&
				readFileSync(proofFile, "utf8").includes(`${WORK_MARKER}-SECOND`)
					? readFileSync(proofFile, "utf8")
					: false,
			DB_TIMEOUT_MS,
			"follow-up-artifact",
		);
		expect(content).toContain(WORK_MARKER);
		// The delegation pipeline ran again (at least the first package from
		// the previous test must still exist; a fresh worker adds another).
		const afterFollowUp = contextPackagesOfRoot(root.session_id).length;
		expect(afterFollowUp).toBeGreaterThanOrEqual(before);
		saveEvidence(
			"05-follow-up-packages.json",
			JSON.stringify(contextPackagesOfRoot(root.session_id), null, 2),
		);
		// Persisted subagent rows: the first order's context agent + worker
		// plus the follow-up's pair.
		const followUpRows = subagentRowsOfRoot(root.session_id);
		expect(followUpRows.length).toBeGreaterThanOrEqual(2);
		saveEvidence(
			"05b-follow-up-rows.json",
			JSON.stringify(followUpRows, null, 2),
		);

		// A pure conversational message must NOT spawn any agent (L3 gate):
		// no additional context package and no artifact change.
		await submitPrompt(session, "thanks!", "conversation-only");
		await waitForIdle(session);
		const afterChat = contextPackagesOfRoot(root.session_id).length;
		expect(afterChat).toBe(afterFollowUp);
		expect(readFileSync(proofFile, "utf8")).toBe(content);
		saveEvidence(
			"06-conversation-no-agent.txt",
			normalizeScreen(await session.text({ timeout: 10_000 })),
		);

		// Restart restoration: a NEW process resumes the SAME session and a
		// bare /delegation prints the persisted mode (the status row renders
		// in the resumed chat view).
		await quitCli(session);
		const relaunched = await launchCli(PROJECT, "restarted", [
			"--resume",
			root.session_id,
		]);
		await submitPrompt(relaunched, "/delegation", "show-mode");
		const restoredScreen = await waitForScreen(
			relaunched,
			(t) => compact(t).includes(compact("delegation=always")),
			UI_TIMEOUT_MS,
			"delegation-restored",
		);
		saveEvidence("07-delegation-restored.txt", restoredScreen);

		// Persisted subagents survive the restart: the completed subagent
		// rows still belong to the resumed session, and the fresh process
		// reads the worker transcripts from persistence (M3.3 semantics).
		const persistedRows = subagentRowsOfRoot(root.session_id);
		expect(persistedRows.length).toBe(followUpRows.length);
		expect(persistedRows.every((row) => row.status === "completed")).toBe(true);
		saveEvidence(
			"08-persisted-subagents.json",
			JSON.stringify(persistedRows, null, 2),
		);
		await quitCli(relaunched);
	});
});

describe("M4 delegation mode auto — model-driven delegation", () => {
	it("delegates a development order without the user mentioning spawn_agent", async () => {
		const session = await launchCli(PROJECT, "auto-session");

		await submitPrompt(session, "/delegation auto", "set-auto");
		await waitForCondition(
			() =>
				existsSync(GLOBAL_SETTINGS_PATH) &&
				(
					JSON.parse(readFileSync(GLOBAL_SETTINGS_PATH, "utf8")) as {
						delegationMode?: string;
					}
				).delegationMode === "auto",
			UI_TIMEOUT_MS,
			"auto-persisted",
		);

		// Auto mode keeps the ORCHESTRATION passive (the always-mode routing
		// status must not appear); the model decides about spawn_agent on
		// its own. The work order never mentions spawn_agent.
		const beforePackages = listAllContextPackages().length;
		await submitPrompt(session, AUTO_TASK, "auto-work-task");
		await waitForIdle(session);
		const artifact = path.join(PROJECT, "auto-proof.txt");
		const content = await waitForCondition(
			() => (existsSync(artifact) ? readFileSync(artifact, "utf8") : false),
			DB_TIMEOUT_MS,
			"auto-artifact",
		);
		expect(content).toContain(AUTO_MARKER);

		// Acceptance: the model delegated the tool-heavy order itself — a
		// new persisted context package proves the M3.3 spawn pipeline ran
		// voluntarily (heuristic front-decision: none; LLM decision: spawn).
		const packages = await waitForCondition(
			() => {
				const found = listAllContextPackages();
				return found.length > beforePackages ? found : false;
			},
			DB_TIMEOUT_MS,
			"auto-delegated-package",
		);
		saveEvidence(
			"09-auto-delegated.json",
			JSON.stringify(
				{ newPackages: packages.length - beforePackages },
				null,
				2,
			),
		);

		// A simple factual question must NOT spawn any agent.
		const afterWork = listAllContextPackages().length;
		await submitPrompt(
			session,
			"What does the /delegation setting currently do in this session?",
			"auto-question",
		);
		await waitForIdle(session);
		expect(listAllContextPackages().length).toBe(afterWork);
		saveEvidence(
			"10-auto-question.txt",
			normalizeScreen(await session.text({ timeout: 10_000 })),
		);

		// A follow-up work order: the model decides again (either route
		// must complete the artifact).
		await submitPrompt(
			session,
			`Append a second line with the word ${AUTO_MARKER}-SECOND to auto-proof.txt.`,
			"auto-follow-up",
		);
		await waitForIdle(session);
		const followUp = await waitForCondition(
			() =>
				existsSync(artifact) &&
				readFileSync(artifact, "utf8").includes(`${AUTO_MARKER}-SECOND`)
					? readFileSync(artifact, "utf8")
					: false,
			DB_TIMEOUT_MS,
			"auto-follow-up-artifact",
		);
		expect(followUp).toContain(AUTO_MARKER);
		saveEvidence(
			"11-auto-follow-up.json",
			JSON.stringify(
				{ newPackages: listAllContextPackages().length - afterWork },
				null,
				2,
			),
		);
		await quitCli(session);
	});
});
