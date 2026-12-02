#!/usr/bin/env node
// M5 benchmark aggregation: reads every run's evidence/metrics.json under
// /tmp/m5-bench and prints the per-test B-vs-F comparison table plus the
// markdown rows for the final report. Read-only.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2] ?? "/tmp/m5-bench";
const n = (v) => (typeof v === "number" ? v : null);
const fmt = (v, digits = 0) =>
	v === null || v === undefined ? "—" : v.toFixed(digits);

const runs = [];
for (const dir of readdirSync(ROOT).sort()) {
	if (dir.startsWith("x-old-") || dir === "matrix-summary.txt") continue;
	const path = join(ROOT, dir, "evidence", "metrics.json");
	try {
		const m = JSON.parse(readFileSync(path, "utf8"));
		runs.push({ dir, m });
	} catch {
		console.error(`skip ${dir} (no metrics.json)`);
	}
}

const cells = new Map();
for (const { dir, m } of runs) {
	const key = `t${m.test}-${m.variant}`;
	if (!cells.has(key)) cells.set(key, []);
	cells.get(key).push({ dir, m });
}

const mean = (xs) =>
	xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;

console.log(
	"| Test | Var | reps | prep s | run s | forkSeed msgs | parentTurn s | in tok (agg) | out tok (agg) | cacheRead | uncached in | result chars | success |",
);
console.log(
	"|---|---|---|---|---|---|---|---|---|---|---|---|---|",
);
for (const key of [...cells.keys()].sort()) {
	const list = cells.get(key);
	const rows = list.map(({ m }) => ({
		prep: n(m.phaseDurationsMs?.prep),
		run: n(m.phaseDurationsMs?.run),
		seed: m.sizes?.forkSeedMessages ?? null,
		turn: n(m.phaseDurationsMs?.parentTurnMs),
		in: n(m.usage?.deltas?.aggregate?.inputTokens),
		out: n(m.usage?.deltas?.aggregate?.outputTokens),
		cache: n(m.usage?.deltas?.aggregate?.cacheReadTokens),
		res: n(m.sizes?.resultTextChars),
		ok: m.success === true,
	}));
	const avg = (f) => mean(rows.map((r) => r[f]).filter((v) => v !== null));
	const uncached = mean(
		rows.map((r) =>
			r.in !== null && r.cache !== null ? r.in - r.cache : null,
		).filter((v) => v !== null),
	);
	console.log(
		`| ${key.split("-")[0].slice(1)} | ${key.split("-")[1]} | ${rows.length} | ${fmt(avg("prep") / 1000, 1)} | ${fmt(avg("run") / 1000, 1)} | ${rows.map((r) => r.seed).join(",")} | ${fmt(avg("turn") / 1000, 1)} | ${fmt(avg("in"))} | ${fmt(avg("out"))} | ${fmt(avg("cache"))} | ${fmt(uncached)} | ${fmt(avg("res"))} | ${rows.filter((r) => r.ok).length}/${rows.length} |`,
	);
}
console.log(`\n# runs: ${runs.length}; source dirs under ${ROOT}`);
