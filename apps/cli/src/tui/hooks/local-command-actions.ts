import {
	type GlobalDelegationMode,
	readContextStrategyGlobally,
	readDelegationModeGlobally,
	setContextStrategyGlobally,
	setDelegationModeGlobally,
} from "@cline/core";
import type { LocalSlashCommandInvocation } from "../utils/skill-command-input";
import type { OpenConfigOptions } from "./use-config-panel";

export interface LocalSlashCommandActionInput {
	name: string;
	isRunning: boolean;
	appendStatus: (text: string) => void;
	openAccount: () => void;
	openConfig: (options?: OpenConfigOptions) => void;
	openMcpManager: () => Promise<boolean>;
	openModelSelector: () => void;
	openSkills: (invocation?: LocalSlashCommandInvocation) => void;
	openThemePicker: () => void;
	invocation?: LocalSlashCommandInvocation;
	runCompact: () => void;
	runFork: () => void;
	runUndo: () => Promise<void>;
	clearConversation: () => Promise<void>;
	openHelp: () => void;
	openHistory: () => void;
	openSubagents: () => void;
	exitCline: () => void;
}

const DELEGATION_USAGE = "Usage: /delegation [off|auto|always]";
const CONTEXT_STRATEGY_USAGE = "Usage: /context-strategy [fork|package]";

/**
 * Pulls the argument following the given command token out of the raw
 * invocation text (e.g. "/delegation always"). Returns undefined when the
 * command was invoked without an argument (typed bare or picked from the
 * palette, which passes no invocation).
 */
function extractCommandArg(
	text: string | undefined,
	commandName: string,
): string | undefined {
	if (!text) return undefined;
	const tokens = text.trim().split(/\s+/);
	const index = tokens.findIndex(
		(token) => token.replace(/^\/+/, "").toLowerCase() === commandName,
	);
	if (index < 0) return undefined;
	return tokens[index + 1];
}

/**
 * Mirrors the /yolo `parseBooleanValue` control-flow shape (trim/lowercase,
 * anything unrecognized comes back undefined) for the tri-state delegation
 * mode, which a boolean parser cannot express.
 */
function parseDelegationMode(
	value: string | undefined,
): GlobalDelegationMode | undefined {
	const normalized = value?.trim().toLowerCase();
	if (
		normalized === "off" ||
		normalized === "auto" ||
		normalized === "always"
	) {
		return normalized;
	}
	return undefined;
}

/**
 * M6 §7: tri-state parser for the persisted context strategy (fork|package),
 * same control-flow shape as parseDelegationMode.
 */
function parseContextStrategy(
	value: string | undefined,
): "fork" | "package" | undefined {
	const normalized = value?.trim().toLowerCase();
	if (normalized === "fork" || normalized === "package") {
		return normalized;
	}
	return undefined;
}

export function runLocalSlashCommandAction(
	input: LocalSlashCommandActionInput,
): boolean | Promise<boolean> {
	const normalized = input.name;
	if (normalized === "config" || normalized === "settings") {
		input.openConfig();
		return true;
	}
	if (normalized === "plugins") {
		input.openConfig({ initialTab: "plugins" });
		return true;
	}
	if (normalized === "skills") {
		input.openSkills(input.invocation);
		return true;
	}
	if (normalized === "mcp") {
		return input.openMcpManager().then(() => true);
	}
	if (normalized === "account") {
		input.openAccount();
		return true;
	}
	if (normalized === "model") {
		input.openModelSelector();
		return true;
	}
	if (normalized === "theme") {
		input.openThemePicker();
		return true;
	}
	if (normalized === "compact") {
		// Autocomplete can invoke local commands while a turn is running. Keep
		// /compact handled, but do not let it take ownership of the active turn's
		// shared running state.
		if (!input.isRunning) {
			input.runCompact();
		}
		return true;
	}
	if (normalized === "fork") {
		input.runFork();
		return true;
	}
	if (normalized === "undo") {
		return input.runUndo().then(() => true);
	}
	if (normalized === "clear") {
		return input.clearConversation().then(() => true);
	}
	if (normalized === "help") {
		input.openHelp();
		return true;
	}
	if (normalized === "history" || normalized === "resume") {
		input.openHistory();
		return true;
	}
	if (normalized === "agents") {
		input.openSubagents();
		return true;
	}
	if (normalized === "delegation") {
		const arg = extractCommandArg(input.invocation?.text, "delegation");
		const mode = parseDelegationMode(arg);
		if (mode !== undefined) {
			setDelegationModeGlobally(mode);
			input.appendStatus(`delegation=${mode}`);
			return true;
		}
		if (arg === undefined) {
			input.appendStatus(`delegation=${readDelegationModeGlobally()}`);
		}
		input.appendStatus(DELEGATION_USAGE);
		return true;
	}
	if (normalized === "context-strategy") {
		// M6 §7: bare invocation shows the persisted strategy; an argument
		// persists the new one. Applies immediately to NEW delegations only
		// (read per spawn) — running workers are never touched.
		const arg = extractCommandArg(input.invocation?.text, "context-strategy");
		const strategy = parseContextStrategy(arg);
		if (strategy !== undefined) {
			setContextStrategyGlobally(strategy);
			input.appendStatus(`context-strategy=${strategy}`);
			return true;
		}
		if (arg === undefined) {
			input.appendStatus(`context-strategy=${readContextStrategyGlobally()}`);
			return true;
		}
		input.appendStatus(CONTEXT_STRATEGY_USAGE);
		return true;
	}
	if (normalized === "quit") {
		setTimeout(input.exitCline, 0);
		return true;
	}
	return false;
}
