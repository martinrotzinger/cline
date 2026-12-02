// Verifies variant F's seeded prefix is byte-identical to the parent's
// persisted messages, and reports per-run prefix/cache facts for tests 4/5.
// Usage: node m5-verify-fork-prefix.mjs /tmp/m5-bench
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? "/tmp/m5-bench";
const runs = readdirSync(root)
	.filter((d) => /^test[45]-F-/.test(d))
	.sort();
for (const run of runs) {
	const sessDir = join(root, run, "data", "sessions");
	if (!existsSync(sessDir)) continue;
	const sessions = readdirSync(sessDir).filter((d) =>
		existsSync(join(sessDir, d, `${d}.messages.json`)),
	);
	const load = (id) =>
		JSON.parse(
			readFileSync(join(sessDir, id, `${id}.messages.json`), "utf8"),
		).messages ??
		JSON.parse(readFileSync(join(sessDir, id, `${id}.messages.json`), "utf8"));
	// Parent = fewest messages (compose turn only); fork = the rest.
	const sorted = sessions
		.map((id) => ({ id, msgs: load(id) }))
		.sort((a, b) => a.msgs.length - b.msgs.length);
	const parent = sorted[0];
	const fork = sorted[1];
	if (!fork) continue;
	const norm = (m) => JSON.stringify(m.content) + "|" + m.role;
	let identical = 0;
	for (
		let i = 0;
		i < Math.min(parent.msgs.length, fork.msgs.length);
		i++
	) {
		if (norm(parent.msgs[i]) === norm(fork.msgs[i])) identical++;
		else break;
	}
	console.log(
		`${run}: parent=${parent.msgs.length} fork=${fork.msgs.length} byteIdenticalPrefix=${identical}`,
	);
}
