/**
 * Composition root for a session's kline context store: immutable original
 * spans + the thematic store, sharing one root directory
 * (`{sessionDataDir}/{sessionId}/kline` unless overridden).
 */

import { join } from "node:path";
import { resolveSessionDataDir } from "@cline/shared/storage";
import { KlineOriginalDataStore } from "./original-data-store";
import { KlineThematicStore } from "./thematic-store";
import type { KlineContextStore } from "./types";

export function resolveKlineRootDir(options: {
	sessionId: string;
	rootDir?: string;
}): string {
	if (options.rootDir && options.rootDir.trim()) {
		return options.rootDir;
	}
	return join(resolveSessionDataDir(), options.sessionId, "kline");
}

export function createKlineContextStore(options: {
	sessionId: string;
	/** Overrides `{sessionDataDir}/{sessionId}/kline` (mainly for tests/hosts). */
	rootDir?: string;
}): KlineContextStore {
	const rootDir = resolveKlineRootDir(options);
	const originals = new KlineOriginalDataStore(rootDir);
	const thematic = new KlineThematicStore(rootDir, (refs) =>
		originals.validateRefs(refs),
	);
	return {
		rootDir,
		originals: {
			persistMessages: (agentId, messages) =>
				originals.persistMessages(agentId, messages),
			readAgentRecords: (agentId) =>
				originals.readAgentRecords(agentId),
			validateRefs: (refs) => originals.validateRefs(refs),
			resolveRef: (ref) => originals.resolveRef(ref),
			readRecord: (ref) => originals.readRecord(ref),
		},
		thematic,
	};
}

