import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	readContextStrategyGlobally,
	readDelegationModeGlobally,
} from "@cline/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatCompactionStatus } from "../utils/compaction-status";
import {
	type LocalSlashCommandActionInput,
	runLocalSlashCommandAction,
} from "./local-command-actions";

function makeActions(
	overrides: Partial<Omit<LocalSlashCommandActionInput, "name">> = {},
): Omit<LocalSlashCommandActionInput, "name"> {
	return {
		isRunning: false,
		appendStatus: vi.fn(),
		openAccount: vi.fn(),
		openConfig: vi.fn(),
		openMcpManager: vi.fn(async () => false),
		openModelSelector: vi.fn(),
		openSkills: vi.fn(),
		openThemePicker: vi.fn(),
		runCompact: vi.fn(),
		runFork: vi.fn(),
		runUndo: vi.fn(async () => {}),
		clearConversation: vi.fn(async () => {}),
		openHelp: vi.fn(),
		openHistory: vi.fn(),
		openSubagents: vi.fn(),
		exitCline: vi.fn(),
		...overrides,
	};
}

describe("runLocalSlashCommandAction", () => {
	it("opens the skills picker with skills", () => {
		const openSkills = vi.fn();
		const actions = makeActions({ openSkills });
		const invocation = {
			text: "please /skills",
			cursorOffset: "please /skills".length,
			replaceRange: { start: "please ".length, end: "please /skills".length },
		};

		const handled = runLocalSlashCommandAction({
			name: "skills",
			invocation,
			...actions,
		});

		expect(handled).toBe(true);
		expect(openSkills).toHaveBeenCalledWith(invocation);
	});

	it("opens settings to the plugins tab with plugins", () => {
		const openConfig = vi.fn();
		const actions = makeActions({ openConfig });

		const handled = runLocalSlashCommandAction({
			name: "plugins",
			...actions,
		});

		expect(handled).toBe(true);
		expect(openConfig).toHaveBeenCalledWith({ initialTab: "plugins" });
	});

	it("does not start compaction while a turn is running", () => {
		const runCompact = vi.fn();
		const actions = makeActions({ isRunning: true, runCompact });

		const handled = runLocalSlashCommandAction({
			name: "compact",
			...actions,
		});

		expect(handled).toBe(true);
		expect(runCompact).not.toHaveBeenCalled();
	});

	it("starts compaction while the session is idle", () => {
		const runCompact = vi.fn();
		const actions = makeActions({ runCompact });

		const handled = runLocalSlashCommandAction({
			name: "compact",
			...actions,
		});

		expect(handled).toBe(true);
		expect(runCompact).toHaveBeenCalledOnce();
	});

	it("waits for clear to reset the runtime session", async () => {
		let resolveClear: (() => void) | undefined;
		const clearConversation = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					resolveClear = resolve;
				}),
		);
		const actions = makeActions({ clearConversation });

		const handled = runLocalSlashCommandAction({
			name: "clear",
			...actions,
		});
		const handledPromise = Promise.resolve(handled);
		let settled = false;
		void handledPromise.then(() => {
			settled = true;
		});

		await Promise.resolve();

		expect(clearConversation).toHaveBeenCalledOnce();
		expect(settled).toBe(false);

		resolveClear?.();

		expect(await handledPromise).toBe(true);
		expect(settled).toBe(true);
	});

	it("waits for undo to finish restoring", async () => {
		let resolveUndo: (() => void) | undefined;
		const runUndo = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					resolveUndo = resolve;
				}),
		);
		const actions = makeActions({ runUndo });

		const handled = runLocalSlashCommandAction({
			name: "undo",
			...actions,
		});
		const handledPromise = Promise.resolve(handled);
		let settled = false;
		void handledPromise.then(() => {
			settled = true;
		});

		await Promise.resolve();

		expect(runUndo).toHaveBeenCalledOnce();
		expect(settled).toBe(false);

		resolveUndo?.();

		expect(await handledPromise).toBe(true);
		expect(settled).toBe(true);
	});

	it("exits Cline with quit", () => {
		vi.useFakeTimers();
		const exitCline = vi.fn();
		const actions = makeActions({ exitCline });

		try {
			const handled = runLocalSlashCommandAction({
				name: "quit",
				...actions,
			});

			expect(handled).toBe(true);
			expect(exitCline).not.toHaveBeenCalled();

			vi.runAllTimers();

			expect(exitCline).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("runLocalSlashCommandAction /delegation", () => {
	const previousGlobalSettingsPath = process.env.CLINE_GLOBAL_SETTINGS_PATH;

	afterEach(() => {
		if (previousGlobalSettingsPath === undefined) {
			delete process.env.CLINE_GLOBAL_SETTINGS_PATH;
		} else {
			process.env.CLINE_GLOBAL_SETTINGS_PATH = previousGlobalSettingsPath;
		}
	});

	async function withTempSettings<T>(
		run: (settingsPath: string) => Promise<T>,
	): Promise<T> {
		const dir = await mkdtemp(join(tmpdir(), "cline-delegation-"));
		const settingsPath = join(dir, "global-settings.json");
		process.env.CLINE_GLOBAL_SETTINGS_PATH = settingsPath;
		try {
			return await run(settingsPath);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}

	it("persists a valid mode switch and echoes the new mode", async () => {
		await withTempSettings(async (settingsPath) => {
			const appendStatus = vi.fn();
			const handled = runLocalSlashCommandAction({
				name: "delegation",
				invocation: {
					text: "/delegation auto",
					cursorOffset: "/delegation auto".length,
				},
				...makeActions({ appendStatus }),
			});

			expect(handled).toBe(true);
			expect(readDelegationModeGlobally()).toBe("auto");
			expect(JSON.parse(await readFile(settingsPath, "utf8"))).toMatchObject({
				delegationMode: "auto",
			});
			expect(appendStatus).toHaveBeenCalledTimes(1);
			expect(appendStatus).toHaveBeenCalledWith("delegation=auto");
		});
	});

	it("prints the current mode and usage when invoked without an argument", async () => {
		await withTempSettings(async () => {
			const appendStatus = vi.fn();
			const handled = runLocalSlashCommandAction({
				name: "delegation",
				...makeActions({ appendStatus }),
			});

			expect(handled).toBe(true);
			expect(readDelegationModeGlobally()).toBe("off");
			expect(appendStatus).toHaveBeenCalledWith("delegation=off");
			expect(appendStatus).toHaveBeenCalledWith(
				"Usage: /delegation [off|auto|always]",
			);
		});
	});

	it("rejects an invalid mode with usage and leaves the mode unchanged", async () => {
		await withTempSettings(async (settingsPath) => {
			const appendStatus = vi.fn();
			const handled = runLocalSlashCommandAction({
				name: "delegation",
				invocation: {
					text: "/delegation bogus",
					cursorOffset: "/delegation bogus".length,
				},
				...makeActions({ appendStatus }),
			});

			expect(handled).toBe(true);
			expect(readDelegationModeGlobally()).toBe("off");
			expect(existsSync(settingsPath)).toBe(false);
			expect(appendStatus).toHaveBeenCalledTimes(1);
			expect(appendStatus).toHaveBeenCalledWith(
				"Usage: /delegation [off|auto|always]",
			);
		});
	});
});

describe("runLocalSlashCommandAction /context-strategy", () => {
	const previousGlobalSettingsPath = process.env.CLINE_GLOBAL_SETTINGS_PATH;

	afterEach(() => {
		if (previousGlobalSettingsPath === undefined) {
			delete process.env.CLINE_GLOBAL_SETTINGS_PATH;
		} else {
			process.env.CLINE_GLOBAL_SETTINGS_PATH = previousGlobalSettingsPath;
		}
	});

	async function withTempSettings<T>(
		run: (settingsPath: string) => Promise<T>,
	): Promise<T> {
		const dir = await mkdtemp(join(tmpdir(), "cline-context-strategy-"));
		const settingsPath = join(dir, "global-settings.json");
		process.env.CLINE_GLOBAL_SETTINGS_PATH = settingsPath;
		try {
			return await run(settingsPath);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}

	it("persists a valid strategy switch and echoes it (M6 §7)", async () => {
		await withTempSettings(async (settingsPath) => {
			const appendStatus = vi.fn();
			const handled = runLocalSlashCommandAction({
				name: "context-strategy",
				invocation: {
					text: "/context-strategy package",
					cursorOffset: "/context-strategy package".length,
				},
				...makeActions({ appendStatus }),
			});

			expect(handled).toBe(true);
			expect(readContextStrategyGlobally()).toBe("package");
			expect(JSON.parse(await readFile(settingsPath, "utf8"))).toMatchObject({
				contextStrategy: "package",
			});
			expect(appendStatus).toHaveBeenCalledTimes(1);
			expect(appendStatus).toHaveBeenCalledWith("context-strategy=package");
		});
	});

	it("switches back to fork", async () => {
		await withTempSettings(async () => {
			const appendStatus = vi.fn();
			runLocalSlashCommandAction({
				name: "context-strategy",
				invocation: {
					text: "/context-strategy fork",
					cursorOffset: "/context-strategy fork".length,
				},
				...makeActions({ appendStatus }),
			});

			expect(readContextStrategyGlobally()).toBe("fork");
			expect(appendStatus).toHaveBeenCalledWith("context-strategy=fork");
		});
	});

	it("bare invocation shows the persisted strategy (default fork)", async () => {
		await withTempSettings(async (settingsPath) => {
			const appendStatus = vi.fn();
			const handled = runLocalSlashCommandAction({
				name: "context-strategy",
				...makeActions({ appendStatus }),
			});

			expect(handled).toBe(true);
			expect(readContextStrategyGlobally()).toBe("fork");
			expect(appendStatus).toHaveBeenCalledTimes(1);
			expect(appendStatus).toHaveBeenCalledWith("context-strategy=fork");
			// Read-only display: nothing is written until an argument is given.
			expect(existsSync(settingsPath)).toBe(false);
		});
	});

	it("rejects an invalid strategy with usage and leaves the setting unchanged", async () => {
		await withTempSettings(async (settingsPath) => {
			const appendStatus = vi.fn();
			const handled = runLocalSlashCommandAction({
				name: "context-strategy",
				invocation: {
					text: "/context-strategy bogus",
					cursorOffset: "/context-strategy bogus".length,
				},
				...makeActions({ appendStatus }),
			});

			expect(handled).toBe(true);
			expect(readContextStrategyGlobally()).toBe("fork");
			expect(existsSync(settingsPath)).toBe(false);
			expect(appendStatus).toHaveBeenCalledTimes(1);
			expect(appendStatus).toHaveBeenCalledWith(
				"Usage: /context-strategy [fork|package]",
			);
		});
	});
});

describe("formatCompactionStatus", () => {
	it("reports when core did not return a compaction result", () => {
		expect(
			formatCompactionStatus({
				messagesBefore: 300,
				messagesAfter: 300,
				compacted: false,
			}),
		).toBe("No compaction needed.");
	});

	it("reports same-count compaction without implying no-op", () => {
		expect(
			formatCompactionStatus({
				messagesBefore: 300,
				messagesAfter: 300,
				compacted: true,
			}),
		).toBe("Compacted context; message count stayed at 300 messages.");
	});

	it("reports empty sessions separately", () => {
		expect(
			formatCompactionStatus({
				messagesBefore: 0,
				messagesAfter: 0,
				compacted: false,
			}),
		).toBe("No messages to compact.");
	});
});
