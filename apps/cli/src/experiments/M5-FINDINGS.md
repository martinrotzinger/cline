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

The fork session's accumulated usage carried `cacheReadTokens: 30,464` of
33,981 gross input (LiteLLM-reported provider cache). The parent-config
clone → identical prefix → provider prefix cache HIT is thus demonstrated
for the `general` model via the local proxy. B's persisted subagent rows do
NOT carry cache fields (SDK `subagentUsage` records input/output only) —
cache comparison for B's subagents is therefore limited; documented as a
measurement constraint, not imputed.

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

(aggregated by `m5-aggregate.mjs`; filled after the matrix completes)

<!-- MATRIX_TABLE -->

## 7. Bewertung

(filled after the matrix completes)
