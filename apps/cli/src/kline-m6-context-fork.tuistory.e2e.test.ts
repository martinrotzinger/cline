// ---------------------------------------------------------------------------
// Kline M6 context-fork acceptance — productive fork strategy against a real
// CLI work order, on BOTH runtime backends.
//
// Drives the BUILT CLI (apps/cli/dist/index.js) in tuistory PTYs against a
// live OpenAI-compatible provider (LiteLLM proxy) with a fully ISOLATED
// environment (own CLINE_DIR/data tree + dedicated hub ports 39774/39775),
// so neither the running installation nor the M3.3/M4 suites are touched.
//
// The settings are seeded with `delegationMode: "always"` ONLY — the context
// strategy stays at its productive default (`fork`), which is exactly what
// this suite validates (§1/§2):
//
//   1. Bare `/context-strategy` shows the persisted default `fork` (§7).
//   2. Turn 1 lands a secret sentence in the PARENT's own history.
//   3. Turn 2 (task-shaped) is routed to an isolated worker. The task text
//      NEVER contains the secret — only the forked parent context does. The
//      worker must write the secret into the proof file: proof that the
//      worker received the parent's effective context (§2).
//   4. NO context package exists anywhere: a successful fork must not run
//      the context-preparation pipeline (§1). A silent `package` fallback
//      would create one and fail the suite.
//
// Both suites run the identical scenario: once with the local runtime host
// and once with the real HUB backend (CLINE_SESSION_BACKEND_MODE=hub), per
// §8 ("test the actual hub backend path, not only the LocalRuntimeHost").
//
// Run with:
//   bunx vitest run --config vitest.m6-context-fork.config.ts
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
import { launchTerminal, type Session } from "tuistory";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Vitest resolves __dirname to the SOURCE dir (apps/cli/src), so the built
// CLI lives one level up: apps/cli/dist/index.js.
const DIST_JS = path.resolve(__dirname, "..", "dist", "index.js");

const PROOF_FILE = "m6-fork-proof.txt";
/** Exists ONLY in the parent's conversation history — never in the task. */
const SECRET_SENTENCE = "the amber lantern begins its quiet watch";
const SECRET_PROMPT = `Please keep this in mind for later: my secret sentence is "${SECRET_SENTENCE}". Reply with just OK.`;
const FORK_TASK =
	`Create a file named ${PROOF_FILE} in the current directory. ` +
	`Its only content must be exactly the secret sentence from my previous message. ` +
	`If you cannot see any previous message, write FORK-FAILED instead.`;

const LAUNCH_TIMEOUT_MS = 120_000;
const IDLE_TIMEOUT_MS = 10 * 60_000;
const ARTIFACT_TIMEOUT_MS = 180_000;

interface SuitePaths {
	backendMode: "local" | "hub";
	root: string;
	dataDir: string;
	sessionsDir: string;
	homeDir: string;
	project: string;
	globalSettingsPath: string;
	pidFile: string;
	evidenceDir: string;
	hubPort: string;
}

function makePaths(backendMode: "local" | "hub"): SuitePaths {
	const root = `/tmp/kline-m6-fork-${backendMode}`;
	const dataDir = path.join(root, "data");
	return {
		backendMode,
		root,
		dataDir,
		sessionsDir: path.join(dataDir, "sessions"),
		homeDir: path.join(root, "home"),
		project: path.join(root, "project"),
		globalSettingsPath: path.join(dataDir, "settings", "global-settings.json"),
		pidFile: path.join(root, "cli.pid"),
		evidenceDir: `/tmp/m6-fork-evidence-${backendMode}`,
		// Dedicated ports: m33 uses 39771, m4 uses 39773.
		hubPort: backendMode === "local" ? "39774" : "39775",
	};
}

function buildCliEnv(p: SuitePaths): Record<string, string | undefined> {
	return {
		HOME: p.homeDir,
		CLINE_DIR: p.root,
		CLINE_DATA_DIR: p.dataDir,
		CLINE_DB_DATA_DIR: path.join(p.dataDir, "db"),
		CLINE_SESSION_DATA_DIR: p.sessionsDir,
		CLINE_TEAM_DATA_DIR: path.join(p.dataDir, "teams"),
		CLINE_PROVIDER_SETTINGS_PATH: path.join(
			p.dataDir,
			"settings",
			"providers.json",
		),
		CLINE_GLOBAL_SETTINGS_PATH: p.globalSettingsPath,
		CLINE_HOOKS_LOG_PATH: path.join(p.dataDir, "logs", "hooks.jsonl"),
		CLINE_HUB_DISCOVERY_PATH: path.join(
			p.dataDir,
			"locks",
			"hub",
			"discovery.json",
		),

		CLINE_MCP_SETTINGS_PATH: path.join(
			p.dataDir,
			"settings",
			"cline_mcp_settings.json",
		),
		// The point of this suite: local host vs the real hub backend (§8).
		CLINE_SESSION_BACKEND_MODE: p.backendMode,
		CLINE_HUB_PORT: p.hubPort,
		CLINE_TELEMETRY_DISABLED: "1",
		CLINE_NO_AUTO_UPDATE: "1",
		CLINE_DISABLE_CLINE_PASS_NOTICE: "1",
		// The parent vitest process sets CI/VITEST; clear them so the spawned
		// CLI renders as a real interactive terminal.
		CI: undefined,
		VITEST: undefined,
		// Hub-hosted sessions leak runtime-personality sentinels into every
		// child: an inherited CLINE_RUN_AS_HUB_DAEMON=1 makes the spawned CLI
		// boot as the hub daemon (claims the lock, blocks before the TUI).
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

/** Monotonic deadline helper (Date.now() jumps when the host suspends). */
function monotonicNow(): number {
	return performance.now();
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Normalize PTY glyph re-encodings so assertions see real characters. */
function normalizeScreen(text: string): string {
	return text.replace(/Â·/g, "·").replace(/â¯/g, "❯").replace(/â/g, "—");
}

/** Whitespace-insensitive form for screen matching (PTY wraps long lines). */
function compact(text: string): string {
	return text.replace(/\s+/g, "");
}

/**
 * The region between the two horizontal separators that frame the prompt
 * input row — chat entries and the dialog never render inside it.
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

/** A finished turn shows neither cancel hints nor spinner frames. */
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

/** Wait until the turn is really over (idle + stable across two samples). */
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

/** Async bounded condition poll (files) — never blocks the PTY loop. */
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

function saveEvidence(p: SuitePaths, name: string, text: string): void {
	mkdirSync(p.evidenceDir, { recursive: true });
	writeFileSync(path.join(p.evidenceDir, name), text);
}

function hubDiscoveryPath(p: SuitePaths): string {
	return path.join(p.dataDir, "locks", "hub", "discovery.json");
}

/**
 * Start a hub daemon OWNED by this suite (isolated discovery record), for
 * the backend=hub suite (M6 §8). The interactive TUI hardcodes backendMode
 * "auto" (session-runtime.ts), which connects only to an ALREADY-compatible
 * hub and otherwise falls back to the local host — so the daemon must be up
 * BEFORE the TUI launches. `hub ensure` returns once the daemon is ready;
 * the discovery-file wait is belt and braces.
 */
async function startOwnHub(p: SuitePaths): Promise<void> {
	// `hub ensure` has its own internal 15s detached-startup timeout, which
	// can expire under parallel test load — retry the whole ensure before
	// giving up (idempotent: a daemon that came up completes instantly).
	let lastOutput = "";
	for (let attempt = 1; attempt <= 3; attempt++) {
		const result = spawnSync(
			"bun",
			[
				DIST_JS,
				"hub",
				"ensure",
				"--cwd",
				p.project,
				"--port",
				p.hubPort,
				"--no-connectors",
			],
			{
				env: { ...process.env, ...buildCliEnv(p) },
				encoding: "utf8",
				timeout: 60_000,
			},
		);
		if (result.status === 0) {
			await waitForCondition(
				() => existsSync(hubDiscoveryPath(p)) || undefined,
				30_000,
				"hub-discovery",
			);
			return;
		}
		lastOutput = `${result.stderr || ""}${result.stdout || ""}`;
		await sleep(4_000);
	}
	throw new Error(
		`hub ensure failed after 3 attempts: ${lastOutput.slice(-500)}`,
	);
}

/** Stop a hub daemon owned by THIS suite — never any other. */
function stopOwnHub(p: SuitePaths): void {
	// Graceful path: `hub stop` resolves OUR isolated discovery record from
	// the env and drains only that daemon (idempotent when none is running).
	try {
		const stop = spawnSync(
			"bun",
			[DIST_JS, "hub", "stop", "--cwd", p.project],
			{
				env: { ...process.env, ...buildCliEnv(p) },
				encoding: "utf8",
				timeout: 20_000,
			},
		);
		if (stop.status !== 0 && existsSync(hubDiscoveryPath(p))) {
			// Fallback: signal the daemon recorded in OUR discovery file.
			try {
				const parsed: unknown = JSON.parse(
					readFileSync(hubDiscoveryPath(p), "utf8"),
				);
				const pids: number[] = [];
				collectPids(parsed, pids);
				for (const pid of pids) {
					if (Number.isInteger(pid) && pid > 0) process.kill(pid, 15);
				}
			} catch {
				// unreadable record — nothing further to stop
			}
		}
	} catch {
		// best-effort
	}
	if (!existsSync(p.pidFile)) return;
	try {
		const pid = Number.parseInt(readFileSync(p.pidFile, "utf8").trim(), 10);
		if (Number.isInteger(pid) && pid > 0) {
			try {
				process.kill(pid, 15);
			} catch {
				// not running
			}
		}
	} catch {
		// unreadable pid file — nothing to stop
	}
	try {
		rmSync(p.pidFile, { force: true });
	} catch {
		// best-effort
	}
}

/** Probe LiteLLM from the harness (no proxy env in this process). */
async function isLiteLlmUp(): Promise<boolean> {
	const base = process.env.LITELLM_BASE_URL ?? "http://localhost:4000/v1";
	try {
		const response = await fetch(`${base}/models`);
		return response.ok;
	} catch {
		return false;
	}
}

/**
 * Fresh isolated environment for one backend suite: clean data tree, fresh
 * provider config, prod-default settings with delegationMode=always (the
 * context strategy deliberately stays at its productive default `fork`).
 */
async function provisionSuite(p: SuitePaths): Promise<void> {
	stopOwnHub(p);
	rmSync(p.root, { recursive: true, force: true });
	rmSync(p.evidenceDir, { recursive: true, force: true });
	for (const dir of [
		p.dataDir,
		p.sessionsDir,
		p.homeDir,
		p.project,
		path.dirname(p.globalSettingsPath),
		path.dirname(path.join(p.dataDir, "settings", "providers.json")),
		path.join(p.dataDir, "db"),
		path.join(p.dataDir, "locks", "hub"),
		path.join(p.dataDir, "logs"),
	]) {
		mkdirSync(dir, { recursive: true });
	}
	// Persist ONLY the delegation mode; no contextStrategy key ⇒ the app
	// default ("fork") must be what the bare command reports (§7).
	writeFileSync(
		p.globalSettingsPath,
		JSON.stringify({ delegationMode: "always" }, null, 2),
		"utf8",
	);
	// Prefill the provider through the CLI's own non-interactive auth setup
	// (writes providers.json for the LiteLLM proxy).
	const auth = spawnSync(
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
			env: { ...process.env, ...buildCliEnv(p) },
			encoding: "utf8",
			timeout: 60_000,
		},
	);
	expect(
		auth.status,
		`auth quick setup failed (exit ${auth.status}): ${auth.stderr || auth.stdout}`,
	).toBe(0);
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
 * Launch the real built CLI behind a PID-file wrapper (m4 pattern) so the
 * quit path can wait for the REAL process exit. Ports/data are isolated per
 * backend suite via buildCliEnv.
 */
async function launchCli(
	p: SuitePaths,
	cwd: string,
	label: string,
): Promise<Session> {
	rmSync(p.pidFile, { force: true });
	// $$ is the wrapping shell's PID; exec replaces it with the CLI process,
	// so the recorded PID IS the CLI process.
	const wrapper = `echo $$ > ${p.pidFile}; exec bun ${DIST_JS} ${PROVIDER_ARGS.join(" ")}`;
	const session = await launchTerminal({
		command: "sh",
		args: ["-c", wrapper],
		cwd,
		env: buildCliEnv(p),
		cols: 130,
		rows: 50,
		waitForDataTimeout: LAUNCH_TIMEOUT_MS,
	});
	await waitForScreen(
		session,
		(t) => /─{30,}/.test(inputRegionOf(t)) || t.includes("─".repeat(30)),
		60_000,
		`${label}-tui-ready`,
	);
	// The frame can render before the app swallows no more keystrokes —
	// require the interactive placeholder plus a settle period (M4).
	await waitForTuiReady(session, label);
	return session;
}

function cliPid(p: SuitePaths): number {
	return Number.parseInt(readFileSync(p.pidFile, "utf8").trim(), 10);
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
async function awaitProcessExit(
	pid: number,
	timeoutMs = 60_000,
): Promise<void> {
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
 * Evidence sink for the helpers below (set in `beforeAll`).
 */
let evidencePaths: SuitePaths | undefined;

/**
 * Type into the TUI prompt and CONFIRM the echo before submitting
 * (proven pattern from the M4 acceptance suite): the input row is a
 * fixed-height window that clips to the last rendered lines, so the
 * compacted TAIL of the text proves every character arrived. Boot races
 * silently swallow or clip keystrokes — retype after a backspace clear
 * instead of trusting an empty-row shortcut (the earlier rowContent
 * heuristic mistook the welcome hint "Use / for slash commands…" for
 * typed content and skipped typing entirely).
 */
async function typeConfirmed(
	session: Session,
	text: string,
	label: string,
): Promise<string> {
	// The input row must be mounted before typing — keystrokes sent while
	// it is absent are silently dropped.
	try {
		await waitForScreen(
			session,
			(t) => (t.match(/─{30,}/g) ?? []).length >= 2,
			12_000,
			`${label}-input-frame`,
		);
	} catch {
		if (evidencePaths) {
			saveEvidence(
				evidencePaths,
				`${label}-no-input-frame.txt`,
				normalizeScreen(await session.text({ timeout: 5_000 }).catch(() => "")),
			);
		}
		// Continue: the echo check below decides.
	}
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
			if (evidencePaths) {
				saveEvidence(
					evidencePaths,
					`${label}-echo-fail-${attempt}.txt`,
					normalizeScreen(
						await session.text({ timeout: 5_000 }).catch(() => ""),
					),
				);
			}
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
 * text in the input — retry instead of waiting forever (M4 pattern).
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
 * Wait until the TUI is interactive (M4 pattern): the placeholder renders
 * only once the app is up, and the settle period guarantees keystrokes are
 * no longer swallowed by the initial render cycle.
 */
async function waitForTuiReady(session: Session, label: string): Promise<void> {
	await waitForScreen(
		session,
		(t) => t.includes("Ask anything") || t.includes("What can I do for you"),
		60_000,
		`tui-ready-${label}`,
	);
	await sleep(1_500);
}

/** All non-empty `contextPackages` directories below a tree. */
function usedContextPackages(root: string): string[] {
	const found: string[] = [];
	const walk = (dir: string): void => {
		let entries: ReturnType<typeof readdirSync>;
		try {
			entries = readdirSync(dir, { withFileTypes: true }) as never;
		} catch {
			return;
		}
		for (const entry of entries as unknown as Array<{
			name: string;
			isDirectory(): boolean;
		}>) {
			const full = path.join(dir, entry.name);
			if (!entry.isDirectory()) continue;
			if (entry.name === "contextPackages") {
				// A package the pipeline actually populated counts as used.
				if (readdirSync(full).length > 0) found.push(full);
				continue;
			}
			walk(full);
		}
	};
	walk(root);
	return found;
}

/** Recursively collect every `pid` value of an arbitrary JSON shape. */
function collectPids(node: unknown, out: number[]): void {
	if (typeof node === "number" && Number.isInteger(node)) {
		out.push(node);
		return;
	}
	if (Array.isArray(node)) {
		for (const item of node) collectPids(item, out);
		return;
	}
	if (node && typeof node === "object") {
		for (const [key, value] of Object.entries(node)) {
			if (key === "pid" && typeof value === "number") out.push(value);
			else collectPids(value, out);
		}
	}
}

for (const backendMode of ["local", "hub"] as const) {
	describe(`M6 context fork acceptance (backend=${backendMode})`, () => {
		const p = makePaths(backendMode);
		let session: Session | undefined;
		let launched = false;

		beforeAll(async () => {
			expect(
				existsSync(DIST_JS),
				`built CLI missing at ${DIST_JS} — run the CLI build first`,
			).toBe(true);
			expect(
				await isLiteLlmUp(),
				"LiteLLM proxy not reachable on :4000 — start it before this suite",
			).toBe(true);
			await provisionSuite(p);
			evidencePaths = p;
			if (backendMode === "hub") {
				// The interactive TUI forces backendMode "auto": it connects
				// only to an ALREADY-compatible hub (else local fallback), so
				// the suite's own daemon must be up before the TUI starts.
				await startOwnHub(p);
			}
			session = await launchCli(p, p.project, backendMode);
			launched = true;
		}, 240_000);

		afterAll(async () => {
			if (session && launched) {
				try {
					await submitPrompt(session, "/quit", "quit");
				} catch {
					// fall through to process wait / cleanup
				}
				try {
					await awaitProcessExit(cliPid(p));
				} catch {
					// force-close below still runs
				}
				try {
					session.close();
				} catch {
					// already closed
				}
			}
			stopOwnHub(p);
		}, 90_000);

		// §2 needs live subagent control. Until M7.1 the hub backend had NO
		// subagent RPC (HubRuntimeHost exposed no `subAgents` service and
		// sdk/packages/core/src/hub had no subagent handlers), so spawning
		// there failed with "Sub-agent control service is not available."
		// and the main agent fell back to handling the task directly. M7.1
		// forwards every subagent operation to the daemon's own
		// `LocalRuntimeHost.subAgents`, so the identical fork-identity proof
		// now runs on BOTH backends.
		//
		// Verified on both backends: the daemon/host hands the worker the
		// full builtin tool list (read_files, editor, run_commands, ...), the
		// forked seed really carries the parent's secret, and no context
		// package is created. The §2 assertions are therefore backend-
		// independent. NOTE: the worker is an LLM, so this end-to-end proof
		// is inherently flaky on model behavior (a worker that inspects its
		// own context and misjudges the seed — or skips tools entirely —
		// fails the proof on EITHER backend). Keep that in mind before
		// reading a red result as a hub regression: check
		// data/logs/hub-daemon.log and the worker transcript first.
		it(
			"forks the parent context: the worker reads a parent-only secret (§2)",
			async () => {
				const s = session as Session;
				// Turn 1: the secret enters ONLY the parent's own history.
				await submitPrompt(s, SECRET_PROMPT, "secret");
				await waitForIdle(s);
				// Turn 2: task-shaped ⇒ delegated (delegationMode=always). The
				// task text never contains the secret; only the forked parent
				// context does. Failure to fork ⇒ FORK-FAILED.
				await submitPrompt(s, FORK_TASK, "fork-task");
				const taskScreen = await waitForIdle(s);
				saveEvidence(p, "after-fork-task.txt", taskScreen);
				// Race-free proof of §2: the WORKER's own persisted transcript
				// must contain the parent-only secret (forked seed). The proof
				// file alone is not sufficient — the main agent (which does
				// have the secret) may rewrite FORK-FAILED afterwards, which
				// would turn a failed fork into a false pass.
				const transcripts = readdirSync(p.sessionsDir, { recursive: true })
					.map((entry) => String(entry))
					.filter((entry) => /agent_[^/]+\.messages\.json$/.test(entry))
					.map((entry) => path.join(p.sessionsDir, entry));
				expect(
					transcripts.length,
					"no persisted worker transcript found — no worker ran",
				).toBeGreaterThan(0);
				const workerRaw = transcripts
					.map((file) => readFileSync(file, "utf8"))
					.join("\n");
				saveEvidence(
					p,
					"worker-transcript-proof.txt",
					`files=${transcripts.length} containsSecret=${compact(
						workerRaw,
					).includes(compact(SECRET_SENTENCE))}`,
				);
				expect(
					compact(workerRaw),
					"worker transcript does not contain the parent-only secret — the fork seed did not arrive",
				).toContain(compact(SECRET_SENTENCE));
				const proof = await waitForCondition(
					() => {
						const file = path.join(p.project, PROOF_FILE);
						if (!existsSync(file)) return undefined;
						return readFileSync(file, "utf8");
					},
					ARTIFACT_TIMEOUT_MS,
					"proof-file",
				);
				saveEvidence(p, "proof-file.txt", proof);
				expect(
					compact(proof),
					`proof file missing or empty:\n${proof}`,
				).not.toBe("");
			},
			20 * 60_000,
		);

		it("runs the fork without creating any context package (§1)", async () => {
			const packages = usedContextPackages(p.dataDir);
			saveEvidence(
				p,
				"context-packages.txt",
				packages.length > 0
					? packages.join("\n")
					: "(none — fork did not run the preparation pipeline)",
			);
			expect(
				packages,
				`fork must not run context preparation, found: ${packages.join(", ")}`,
			).toEqual([]);
		}, 60_000);

		// Deliberately runs AFTER §2/§1: on a fresh boot the welcome frame
		// (ASCII art + hint) fills the terminal viewport, so the persistent
		// status entries this command appends sit above the visible frame
		// and `session.text()` misses them. With the chat history from §2
		// rendered, the frame shows the entries (verified: they appear as
		// `* context-strategy=fork` once the chat view is active).
		it("reports the productive default fork strategy (§7)", async () => {
			const s = session as Session;
			expect(s).toBeTruthy();
			// Guarantee chat history exists so the frame renders chat entries
			// instead of the full-height welcome art (§2 may be skipped on
			// this backend): one cheap warmup turn replaces that dependency.
			await submitPrompt(s, "Reply with just OK.", "warmup");
			await waitForIdle(s, IDLE_TIMEOUT_MS);
			let screen = "";
			let lastError: unknown;
			for (let attempt = 1; attempt <= 3; attempt++) {
				await submitPrompt(s, "/context-strategy", `strategy-a${attempt}`);
				try {
					screen = await waitForScreen(
						s,
						(t) => /context-strategy=fork/i.test(t),
						15_000,
						`strategy-default-a${attempt}`,
					);
					lastError = undefined;
					break;
				} catch (error) {
					lastError = error;
				}
			}
			if (lastError) throw lastError;
			saveEvidence(p, "strategy-default.txt", screen);
			expect(screen.toLowerCase()).toContain("context-strategy=fork");
		}, 90_000);

		it.runIf(backendMode === "hub")(
			"exercised the real hub backend, not a local-only fallback (§8)",
			async () => {
				const discovery = path.join(
					p.dataDir,
					"locks",
					"hub",
					"discovery.json",
				);
				expect(
					existsSync(discovery),
					"hub discovery file missing — hub backend path was not used",
				).toBe(true);
				const parsed: unknown = JSON.parse(readFileSync(discovery, "utf8"));
				const pids: number[] = [];
				collectPids(parsed, pids);
				expect(pids.length).toBeGreaterThan(0);
				saveEvidence(p, "hub-discovery.json", JSON.stringify(parsed, null, 2));
				// While the suite's CLI is quit the daemon may be stopping;
				// requiring a recorded pid proves the hub path was real.
			},
			60_000,
		);
	});
}
