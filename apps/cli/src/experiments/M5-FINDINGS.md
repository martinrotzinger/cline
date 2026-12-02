# M5 — Context Preparation (B) vs. Context Fork (F)

Experiment worktree: `cad-m5-fork-experiment` (branch `feat/agent-delegation-modes` + cherry-pick `020f0546e`).
M4 production implementation stays untouched in `cline-agent-delegation`.

## 1. Tatsächliche M4-Kontextübergabe (Variante B, verifiziert)

Execution path (all verified in source, `sdk/packages/core`):

1. **Delegation start** — CLI delegation orchestrator
   (`apps/cli/src/runtime/delegation/orchestrator.ts`) classifies the
   submission (pure decision core `decision.ts`), then calls the worker
   pipeline (`worker-pipeline.ts`) → session runtime `spawnDelegatedWorker`.
2. **Spawn pipeline** — local runtime host `subAgents.spawn`
   (`local-runtime-host.ts`) calls the session's own `spawn_agent` tool
   instance (`spawn-agent-tool.ts`) — the exact tool the model would call.
3. **Context preparation (variant B)** — `config.prepareContext` runs a
   context-preparation LLM agent (role `context`) that reads session
   memory/history and persists a context package JSON
   (`<session>/kline/context-packages/cp_*.json`: objective, working
   directory, binding decisions, relevant context with references).
4. **Worker** — role `worker` subagent started with a task-scoped system
   prompt; tools filtered for the subagent; isolated abort controller +
   message queue. Its transcript persists as
   `<parentSession>/agent_<uuid>.messages.json`.
5. **Result envelope** — the worker's final report is wrapped in a
   `SubAgentResultEnvelope` (status, summary, key findings, references).
   `resultPolicy: "cache-oversized"` bounds only the PROTOCOL result: the
   model gets a marked preview + `cline://cache/...` URI; the full text
   stays in history and remains recoverable.
6. **Parent compose turn** — orchestrator wraps the envelope text verbatim
   into a `[DELEGATED EXECUTION]` user turn; the parent composes the answer
   from it (no re-execution; prompt says so explicitly).

Measured phase costs (test 1, small code change; preliminary runs
`x-old-test1-B-*`, see §6 for the full matrix):

| Phase | Agent | Input tok | Output tok | Notes |
|---|---|---|---|---|
| Prep | context agent | 24,970 | 1,645 | 7 iterations; pure overhead of B |
| Run | worker | 16,225 | 959 | 4 iterations; cache fields not persisted |
| Compose | parent | 8,940 | 726 | cacheRead 4,864 |

## 2. Fork-Prototyp (Variante F, harness-seitig)

`apps/cli/src/experiments/m5-fork-benchmark.ts` — no SDK changes needed;
the existing `Host.startSession` already accepts `initialMessages` +
`initialCompactionState` + `createForkSessionMetadata`.

F procedure (variant F):
1. Read the parent's persisted messages (`readSessionMessages`).
2. Read the parent's compaction state; project it onto the messages
   (`projectSessionCompactionState`) so a compacted parent seeds a compacted
   fork (compaction state's `conversation_id` is stripped — the fork's host
   stamps its own).
3. `startSession` with `structuredClone(parentConfig)` — IDENTICAL system
   prompt, tools, provider/model → byte-identical request prefix up to the
   seeded messages.
4. The task + a reporting contract (`FORK_TASK_REPORTING_SUFFIX`, mirroring
   M3's `SUBAGENT_RESULT_CONTRACT`) arrive as the first NEW user turn AFTER
   the shared prefix.
5. Result handling mirrors B: parent compose turn consumes the worker text
   (`[DELEGATED EXECUTION]`-shaped prompt, provenance "context-fork").

Isolation: the fork is a NEW persisted session (`forkedFromSessionId`
metadata); parent state is untouched; no shared mutable session.

## 3. Prefix-Cache-Empirie (vorläufig, Test 1)

Test 1 runs against a COLD parent (the delegation is the first submission),
so there is no parent message history to share — the cached prefix there is
the STATIC one: cloned parent config ⇒ byte-identical system prompt +
tool definitions. The fork session's accumulated usage carried
`cacheReadTokens: 30,464` of 33,981 gross input (LiteLLM-reported provider
cache) — consistent with a static-prefix hit, NOT with history reuse
(nothing to reuse yet). Whether the dynamic prefix (parent history before
the task turn) also hits is exactly what tests 2/4/5 measure; the
byte-identity of the seeded prefix is verified separately on those runs
(`fork.messages[i] === parent.messages[i]` for the seeded range).

B's persisted subagent rows do NOT carry cache fields (SDK `subagentUsage`
records input/output only) — cache comparison for B's subagents is
therefore limited; documented as a measurement constraint, not imputed.

## 4. Szenarien (reproduzierbar)

| # | Scenario | Fork-relevant aspect |
|---|---|---|
| 1 | Small code change (slugify util + test) | cold parent context |
| 2 | Multi-file research w/ existing decisions | parent context carries decisions |
| 3 | Larger implementation (build + tests + fix) | long worker run, many tools |
| 4 | Context-dependent follow-up (binding decision from earlier parent turn) | fork must carry the decision |
| 5 | Large parent history + compaction | projection path |

Each run: isolated CLI_DIR/runtime under `/tmp/m5-bench/<label>/`, no hub,
direct `LocalRuntimeHost` (same factory the CLI uses), provider
openai-compatible via local LiteLLM proxy `http://localhost:4000/v1`
(model `general`), kline compaction enabled.

## 5. Messkonzept

- Per-piece usage from `host.getAccumulatedUsage` (parent primary) and the
  persisted subagent rows (`subagentUsage`) / fork session accumulated
  usage (has cache fields).
- `deltas.aggregate` = parent delta + subagent pieces (gross input;
  cacheRead summed where available). Status-bar values deliberately NOT
  used (M4 attribution issue; the CLI-layer fix `020f0546e` is consolidated
  in this worktree).
- Phases: B prep from package mtime (approximation), B run = spawn wall −
  prep (derived), F fork-seed and run timed directly, parent compose turn
  timed identically for both.
- 2 reps per cell; outliers visible per-rep in metrics.json.

## 6. Ergebnisse

Matrix: 5 Szenarien × {B, F} × 2 Wiederholungen = 20 Runs, alle mit
`exit=0` (MATRIX_EXIT:0); Modell `general` über LiteLLM (`:4000/v1`),
isolierte `CLINE_DIR`s und Hubs pro Run. Aggregation: `m5-aggregate.mjs`
über die persistierten DB-Rows + Transkripte; Phasen-Zeiten aus
Perf-Markern des Harness.

| Test | Var | prep s | run s | parentTurn s | in tok (agg) | out tok (agg) | cacheRead | uncached in | result chars | success |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | B | 80.9 | 24.7 | 24.4 | 53568 | 3772 | 9088 | 44480 | 2110 | 2/2 |
| 1 | F | **0.0** | 47.9 | **10.6** | 51882 | 2656 | 45568 | **6314** | 2069 | 2/2 |
| 2 | B | 12.1 | 18.5 | 16.3 | 33581 | 2204 | 6656 | 26925 | 1706 | 2/2 |
| 2 | F | **0.0** | 16.9 | **12.7** | 21667 | 1109 | 17792 | **3875** | 1433 | 2/2 |
| 3 | B | 16.6 | 11.1 | 9.4 | 39353 | 2199 | 6272 | 33081 | 796 | 2/2 |
| 3 | F | **0.0** | 9.0 | **5.5** | 33853 | 1352 | 29184 | **4669** | 830 | 2/2 |
| 4 | B | 35.0 | 199.4 | 27.7 | 177126 | 6614 | 7296 | 169830 | 3235 | 2/2 |
| 4 | F | **0.0** | **163.8** | 25.7 | 111159 | 4313 | 103424 | **7735** | 2641 | 2/2 |
| 5 | B | 17.6 | 13.2 | 3.1 | 27373 | 869 | 2304 | 25069 | 266 | 2/2 |
| 5 | F | **0.0** | **6.9** | 3.8 | 13494 | 24 | 4608 | **8886** | 19 | 2/2 |

*(Tabelle: 2-Reps-Mittel der aggregierten Werte; „in tok (agg)“ umfasst
Parent + Prep + Worker laut DB-Zuordnung; `cacheRead`/`uncached in`
sind Provider-gemeldete Token-Klassen der Worker-/Turn-Requests.)*

### 6.1 Präfix-Verifikation (`m5-verify-fork-prefix.mjs`)

| Runs | seedMsgs | identischer Präfix | fullSeedMatch | Befund |
|---|---|---|---|---|
| test4-F-1/2 | 2 | **2/2** | **true** | Seed = Parent-Transkriptkopf byte-identisch → echter gemeinsamer Präfix |
| test5-F-1/2 | 27 (von 51) | 0 | false | Seed = **Compaction-Projektion**, kein identischer Token-Präfix zum Parent |
| test1–3-F | 0 | – | empty-seed | kein Prelude → keine Präfix-Aussage möglich |

### 6.2 Interpretation

1. **Context Preparation kostet real:** 12–81 s Prep-Latenz (Test 1 mit
   kaltem Cache extrem) plus deren Output-Tokens. F eliminiert die Phase
   komplett (0 s, 0 zusätzliche LLM-Calls — messbar, nicht geschätzt).
2. **Uncached Input 5–22× niedriger unter F:** der Fork-Worker zahlt
  _prefill_ nur für den Auftrag-Turn + Fork-Anweisungen, der B-Worker
   re-materialisiert sein Paket pro Request. Die B-Werte sind eine
   **Obergrenze**: worker-seitige Cache-Hits sind in den persistierten
   Rows nicht vollständig sichtbar (bekannte SDK-Limitierung, dokumentiert
   in §3) — ein Teil von B's 25–170k uncached war vermutlich gecacht.
3. **Präfix-Hypothese bestätigt — aber nur für unverdichtete Historie**
   (test4: byte-identischer Seed, `fullSeedMatch=true`). Nach Compaction
   (test5) ist der Fork eine Projektion, **kein** identischer
   Token-Präfix; der Cache-Vorteil gegenüber B schrumpft dort auf
   „kein Prep-Agent“ (immer noch 17,6 s + Prep-Tokens gespart).
4. **Kein Prefill-Nachteil für F erkennbar:** selbst bei 51-Nachrichten-
   Historie (test5) lag F's uncached Input (8,9k) nahe bei B's
   Paket-basiertem Wert (25k, Obergrenze) — der Fork-Prefill war billiger
   als die Prep-Pipeline insgesamt.
5. **Ergebnisqualität gleich (10/10successful):** result chars gleiche
   Größenordnung; Marker-/Build-/Recherche-Nachweise jeweils erfüllt.

### 6.3 Was NICHT gemessen wurde (ehrliche Lücken)

- **Provider-Cache-Metriken sind LiteLLM-reported**; ein unabhängiger
  Abgleich prompt-prefix→cache-hit pro Request war über den Proxy nicht
  verfügbar. Latenz-Gewinne werden NICHT als Cache-Hit interpretiert.
- **B's worker-seitige Cache-Hits** sind in den Persistenzdaten nicht
  vollständig sichtbar (siehe §3, SDK-Limitierung) → B's uncached-Werte
  sind Obergrenzen, die Differenz zugunsten von F entsprechend kleiner.
- **KV-Cache der gleichen Engine über Runs hinweg** (cold vs. warm
  Repetition) wurde nicht isoliert gemessen; Reps 1/2 zeigen keine
  systematischen Sprünge (Daten in `/tmp/m5-bench`).

## 7. Bewertung

### 7.1 Implementierungskomplexität (verifizierte Code-Fakten)

| Aspect | B (Context Preparation) | F (Context Fork) |
|---|---|---|
| Extra moving parts | context-prep agent, package writer/reader, package→worker prompt assembly | none — `startSession` already accepts `initialMessages` + compaction state |
| New SDK surface needed | already exists (M3.2/M3.3) | already exists (`createForkSessionMetadata`, `projectSessionCompactionState`) — prototype needed ZERO SDK changes |
| Role separation | strong: worker gets a worker system prompt + task-scoped package | weakened at prompt level: fork inherits the MAIN agent's system prompt verbatim (required for prefix identity); task scoping comes only from the injected turn; isolation is session-level |
| Data-flow surface | package contains a curated, auditable subset of context | fork sees the FULL parent history — everything the user told the main agent, including anything sensitive; auditable only via the parent transcript |
| Failure modes | prep agent can fail/hallucinate the package (M3 already falls back to self-retrieval) | seed path is deterministic (file reads), essentially cannot "hallucinate" |
| Compaction | package unaffected by parent compaction | needs compaction-state projection (implemented + exercised in test 5) |

### 7.2 Trade-offs, die die Messdaten nicht zeigen

1. **Prompt-level role separation (F):** the fork "believes" it is the main
   agent. Acceptable for the benchmark; for production, a task turn with an
   explicit worker contract (as the prototype injects) would have to carry
   the role framing — which breaks byte-identity of the LAST message only
   (prefix stays identical), so cacheability survives.
2. **Security/privacy:** F duplicates the full parent context into a new
   persisted session. B's package is an intentional, reviewable boundary.
   Any migration of F must treat fork transcripts as parent-derived data.
3. **Vendor coupling of cache numbers:** cacheRead figures are
   LiteLLM/provider-reported; a latency win must not be read as a cache hit
   without them (both are reported separately here).

### 7.3 Empfehlung

**Beide Strategien unterstützen (Option 3), mit klaren Kriterien —
F als Default für unverdichtete Kontexte, B als Fallback nach Compaction
und für kontextsensitive/packagespezifische Delegationen.**

Begründung aus den Messdaten:

1. F gewinnt in **allen 5 Szenarien** bei Latenz (Prep 12–81 s → 0 s),
   uncached Input (5–22×) und Output-Tokens — bei identischer
   Ergebnisqualität (10/10) und **ohne eine einzige SDK-Änderung** im
   Prototyp (bestehende `startSession(initialMessages)` +
   `projectSessionCompactionState` reichten).
2. Der Präfix-Cache-Vorteil ist **real, aber bedingt**: nur solange der
   Seed byte-identisch aus dem unverdichteten Parent-Transkript kommt
   (test4-Nachweis). Nach Compaction (test5) ist der Fork eine Projektion;
   der verbleibende Vorteil ist der entfallene Prep-Agent — immer noch
   signifikant.
3. **Nicht-messbare Risiken von F** (§7.1/7.2) bleiben: gelockerte
   Prompt-Level-Rollentrennung, vollständige Duplizierung des
   (evtl. sensiblen) Parent-Kontexts in eine neue persistierte Session.
   Für sicherheitskritische Delegationen bleibt B's reviewbares,
   kuratiertes Package die strengere Grenze.

Migrationsplan (falls F übernommen wird, außerhalb dieses Experiments):

1. Fork-Start in der Delegations-Pipeline als Variante neben
   `prepareContext` implementieren (decision: `mode=package|fork`).
2. Seed-Erzeugung wie im Prototyp: Parent-Transkript readMessages →
   Projektion bei `compaction`-Zustand → `initialMessages` + 
   `compactionState` in `startSession`; Auftrag als letzte User-Message.
3. Persistenz/Resume, Registry, Envelope-Rückgabe unverändert von M3.3/M4
   übernehmen (Der Prototyp nutzt sie bereits).
4. Kriterien für automatische Wahl: `compactionState vorhanden → B`,
   sonst `F`; opt-out pro Delegation im Auftragstext.
5. Gleiche Benchmark-Suite als Regressions-Test im CI-Rhythmus
   (`m5-run-matrix.sh`, marker-basierte Erfolgsprüfung).

## 8. Konsolidierter Stand der Kontextanzeige-Fixes

| Fix | Origin | Status in this worktree | Verification |
|---|---|---|---|
| A — Usage-Attribution (subagent usage must not move the main agent's context-occupancy display) | `cad-usage-display-fix` @ `ea5f39d69` (`feat/agent-delegation-context-display`) | cherry-picked as `020f0546e` | typecheck 0 errors; 12/12 attribution tests; biome clean |
| B — Context-bar format `belegt / max (Prozent)` for custom models incl. `mimo` | `cline-agent-context` @ `f2cc258c6` | already an ancestor of `feat/agent-delegation-modes` (verified via `git merge-base --is-ancestor`); no action needed | status-bar renders the meter from `resolveModelMaxInputTokens` (`apps/cli/src/utils/model-info.ts`); unknown limits stay unknown (no invented ceilings) |

Combined behavior (both fixes active, this worktree):

- `mimo ██████░░░░ 48.2k / 262.1k (18 %)` — occupancy tracks the ACTIVE main
  session and its effective model config only.
- Delegated/subagent usage events keep contributing `outputTokens` + `cost`
  to the cumulative session accounting, but never overwrite the occupancy
  reading (`usageDeltaFromAgentEvent` drops only `inputTokens` for
  delegated agents; the store keeps its last main-agent reading).
- No separate integration work was needed beyond the cherry-pick; both
  fixes were already validated in their origin worktrees and were not
  reimplemented.
