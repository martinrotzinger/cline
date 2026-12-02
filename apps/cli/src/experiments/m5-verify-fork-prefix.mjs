// Verifies variant F's seeded prefix is byte-identical to the parent's
// persisted messages (the KV-cache eligibility claim), using the EXPLICIT
// session identities recorded in each run's evidence/metrics.json.
// Usage: node m5-verify-fork-prefix.mjs /tmp/m5-bench
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? "/tmp/m5-bench";
const runs = readdirSync(root)
	.filter((d) => /^test\d+-F-/.test(d))
	.sort();
for (const run of runs) {
	const metricsPath = join(root, run, "evidence", "metrics.json");
	if (!existsSync(metricsPath)) continue;
	const metrics = JSON.parse(readFileSync(metricsPath, "utf8"));
	const ids = metrics.sessionIds ?? {};
	if (!ids.parent || !ids.forkSession) continue;
	const sessDir = join(root, run, "data", "sessions");
	const load = (id) => {
		const p = join(sessDir, id, `${id}.messages.json`);
		if (!existsSync(p)) return undefined;
		const d = JSON.parse(readFileSync(p, "utf8"));
		return d.messages ?? d;
	};
	const parent = load(ids.parent);
	const fork = load(ids.forkSession);
	if (!parent || !fork) continue;
	// The seed is a SNAPSHOT taken at fork time: the fork's first
	// `forkSeedMessages` messages must be byte-identical to the parent's
	// first `forkSeedMessages` messages (role + exact content serialization),
	// with the fork's task instruction appended AFTER that prefix. Tests 1-3
	// have no prelude, so the seed is legitimately empty ("[]" → 2 chars).
	const seedCount = metrics.sizes?.forkSeedMessages ?? 0;
	const norm = (m) => JSON.stringify([m.role, m.content]);
	let identical = 0;
	for (
		let i = 0;
		i < Math.min(parent.length, fork.length, seedCount);
		i++
	) {
		if (norm(parent[i]) === norm(fork[i])) identical++;
		else break;
	}
	const fullSeedMatch = seedCount === 0 ? null : identical === seedCount;
	console.log(
		`${run}: parentMsgs=${parent.length} forkMsgs=${fork.length} seedMsgs=${seedCount} identicalPrefix=${identical} fullSeedMatch=${fullSeedMatch ?? "empty-seed(no-prelude)"} seedChars=${metrics.sizes?.forkSeedChars ?? "?"}`,
	);
}
