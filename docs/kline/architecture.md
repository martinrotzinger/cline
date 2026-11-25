# Kline Agent Context Architecture

> Branch: `feat/agent-context-architecture` · Milestone M1 (Persistent Thematic Context)

Design principle: **Context is a cache. Persistent knowledge is the source of
truth.** The active LLM context is a bounded working set, not a knowledge
store. Long-running work must not grow the main agent's active context
proportionally to the work performed, and no earned knowledge may be lost.

---

## 1. Existing architecture (Phase 0 findings)

### 1.1 The three conversation layers

These three things are architecturally distinct and must not be conflated:

| Layer | Owner | Location |
| --- | --- | --- |
| **Canonical (persisted) transcript** | `ConversationStore` + `UnifiedSessionPersistenceService` | `{sessionsDir}/{sessionId}/{sessionId}.messages.json` (append-only JSON) |
| **UI transcript** | Display messages (`metadata.displayOnly`) + host event bridges | Same file (display-only entries re-inserted on restore), plus host-side UI state |
| **Active LLM context** | `prepareTurn` chain → `MessageBuilder.buildForApi` | Built per request; never persisted as-is |

Key files:

- `sdk/packages/core/src/session/stores/conversation-store.ts` — in-memory
  canonical message list (`MessageWithMetadata[]`).
- `sdk/packages/core/src/session/services/persistence-service.ts` — session
  manifest + transcript persistence (file or SQLite adapter).
- `sdk/packages/core/src/session/services/message-builder.ts` — provider-safe
  projection: tool-result truncation, media budget, stale-read rewrites,
  missing-tool-result repair. Builds the API payload from canonical messages.
- `sdk/packages/core/src/session/models/session-compaction.ts` — compaction
  sidecar state (`source_prefix_hash`, `source_message_count`, compacted
  messages) and `projectSessionCompactionState()`.

### 1.2 Compaction today

`createContextCompactionPrepareTurn(config)` (in
`extensions/context/compaction.ts`) builds the per-turn `prepareTurn`. When the
estimated request size crosses 90% of the effective input budget, a strategy
runs:

- **`basic`** (`basic-compaction.ts`) — deterministic. Folds dropped spans into
  dropped-work summaries (files read/edited, commands ran) plus recent
  assistant text. No LLM call.
- **`agentic`** (`agentic-compaction.ts`) — LLM summarization
  (`generateSummary` → provider). Cut index from `findCutIndex()` honoring
  `preserveRecentTokens`; incremental re-summarization (previous summary +
  messages after the last summary). Summarizer budget projection via
  `buildBudgetProjection`.

Both produce a `compaction_summary` message (`metadata.kind =
"compaction_summary"`). `createCompactionStateAwarePrepareTurn` wraps the
strategy, projects an existing sidecar (`projectSessionCompactionState`),
persists new sidecar state via `saveState` (stale-write guarded, write-queued,
OCC-protected), and hands the result to the runtime.

Reliability properties already in place (previous compaction-reliability work,
present on this branch):

- Agentic failure **and decline** fall back to `basic`; overflow recovery
  forces deterministic compaction; custom compactors are held to the same
  acceptance bar (strictly smaller, within target).
- Compaction is a **projection**: the canonical transcript keeps every message;
  only the working context shrinks. Sidecar state that fails projection is
  replaced on the next compaction.
- Custom model metadata (maxInputTokens/contextWindow, custom summarizer
  metadata) is preserved through the summarizer config resolution
  (`e156a2ef0 fix(llms): preserve custom model metadata`).

**What compaction discards today:** everything except the summary text and a
file-operations summary. Tool results, decision rationale, and evidence are
lost from the *active* context (they survive only in the canonical transcript
file, with no stable way to reference individual messages).

### 1.3 Large tool-result offloading

`ToolResultCache` (`session/services/tool-result-cache.ts`): oversized tool
results are stored under `cline://cache/{sessionId}/{uuid}.result.txt`;
`MessageBuilder` inserts a recovery notice and `read_files` can read cache
URIs with line ranges. **Volatile**: 16 MiB cap, LRU/idle eviction, lost on
restart.

### 1.4 Subagents

- **Native `spawn_agent` tool** (`extensions/tools/team/spawn-agent-tool.ts`):
  spawns a delegated agent with its own conversation, its own toolset (full
  builtin tools), parent abort signal, lifecycle hooks
  (`onSubAgentStart/End`). Result returned to the model as a compact tool
  result `{text, iterations, finishReason, usage}` — the subagent transcript
  is **not** copied into the parent context.
- **Persistence**: subagent transcripts persist via
  `SessionArtifacts.subagentArtifactPaths()` as
  `{sessionsDir}/{rootSessionId}/{agentId}.messages.json`; sub-session ids via
  `makeSubSessionId(rootSessionId, agentId)`.
- **Team runtime** (`AgentTeamsRuntime`): teammates, durable tasks, mailbox,
  mission log, queued/parallel runs with retries and leases, outcomes with
  reviewed fragments. Persisted via file/SQLite team stores.

**Conclusion:** subagent plumbing for M2 exists natively (isolated context,
tools, persistence, compact results). M1 does not modify it.

### 1.5 Reusable vs. missing

| Capability | Status |
| --- | --- |
| Canonical transcript + atomic JSON writes | ✅ reuse (`writeFileAtomic`) |
| Compaction pipeline + fallback chain | ✅ extend (add strategy) |
| Compaction sidecar + restart-safe projection | ✅ reuse |
| File-based retrieval (`read_files`, absolute paths + line ranges) | ✅ reuse — no new retrieval framework |
| Token estimation + budget projection | ✅ reuse |
| Stable references into past messages | ❌ missing → **M1** |
| Thematic (topic-organized) persistent knowledge | ❌ missing → **M1** |
| Controlled consolidation (validated sources, contradiction handling) | ❌ missing → **M1** |
| Context-size instrumentation | ❌ partial (compaction telemetry) → **M1** adds metrics ledger |

---

## 2. M1 architecture: Persistent Thematic Context

### 2.1 Data flow

```text
conversation grows
      |
      v
compaction triggered (90% budget, unchanged)
      |
      v
[1] Preserve original data      -> kline/original/{spanId}.jsonl (atomic, before any LLM call)
      |
      v
[2] Extract knowledge (LLM)     -> structured extraction (topics, decisions, active context)
      |                            refs validated against [1]
      v
[3] Consolidate thematic memory -> kline/context/topics/*.md (append-only entries)
      |                            kline/context/index.md, active-context.md
      v
[4] Compact active context      -> summary message (active context + binding decisions
      |                            + topic index + retrieval hint) + preserved tail
      v
agent continues; later reloads details via read_files (absolute paths, line ranges)
```

Failure semantics: if step 2 or 3 fails, the strategy declines and the
existing fallback chain runs `basic` compaction. Original data is *already*
preserved at that point, so no information is lost and Cline keeps working.

### 2.2 On-disk layout

```text
{rootDir}/                          rootDir = {sessionsDir}/{sessionId}/kline  (overridable)
  original/
    {spanId}.jsonl                  one JSON record per line (atomic write, fsync)
    index.json                      span registry: {spans: {spanId: {file, lines, createdAt}}}
  context/
    index.md                        compact topic index (table)
    active-context.md               latest compact active summary
    topics/{slug}.md                append-only consolidated knowledge per topic
    journal.jsonl                   write-ahead journal for crash recovery
    .lock                           advisory lock (stolen after staleness)
  metrics.jsonl                     one metrics record per compaction (benchmark/telemetry)
```

`rootDir` defaults to the session's artifact directory
(`resolveSessionDataDir()/{sessionId}/kline`), i.e. task data storage, **not**
the project repository — internal context data is never written into the
user's repo.

### 2.3 Stable references

A reference is minted by the program, never by the model:

```text
kline://original/{agentId}/{spanId}#L{line}
```

- `{spanId}.jsonl` line `L` holds exactly one persisted message
  (`{line, id, ts, role, message}`), so one line = one original message.
- The store validates every reference cited by the extraction against the span
  registry (`spanId` known, `1 <= line <= lines`). Invalid references are
  dropped; an entry that loses all references is downgraded to *unverified*.
- For retrieval, references resolve to **absolute file path + line number**,
  directly readable by the existing `read_files` tool
  (`{sessionsDir}/{sessionId}/kline/original/{spanId}.jsonl`,
  `start_line: L`). No new retrieval mechanism, no duplication of
  conversation history — the JSONL file *is* the durable reference target.

### 2.4 Thematic knowledge (topic files)

Topics are organized by subject, not by time. Topic slugs are produced by the
extraction (new topics created on demand, existing topics updated) with hard
caps against fragmentation (max topics per session, max new topics per
compaction, max entries per topic per compaction).

Topic file structure (append-oriented; incremental consolidation):

```markdown
# bandwidth-scheduler
- created: 2026-11-25T10:00:00Z
- updated: 2026-11-25T11:30:00Z
- entries: 3

## Overview
Per-NIC FIFO scheduling for camera captures.

## Entries

### [e-0001] 2026-11-25T10:00:00Z decision verified=true
Adopt per-NIC FIFO scheduling.
Supersedes: (none)
Sources:
- kline://original/lead/s0001_...#L12
```

Consolidation rules (enforced by code, not by the model):

- Entries are **appended**, never silently overwritten; superseded knowledge is
  marked by the new entry's `Supersedes:` list and the extractor may emit an
  explicit `contradiction` entry. The overview is refreshed but history stays.
- `verified=true` requires >= 1 valid source reference; otherwise the entry is
  stored as `verified=false` (hypothesis). Unverified entries never masquerade
  as verified facts.
- Original data is immutable; topic files reference it.
- Every entry has a deterministic id (`{spanId}:{n}`) making journal replay
  idempotent.

### 2.5 Active context after compaction

The compaction result is a single `compaction_summary` message (existing
metadata kind — display and projection keep working) containing:

1. **Active Context** — goal, current state, next steps (bounded length).
2. **Binding Decisions** — verbatim inline (survive all future compactions;
   the extraction prompt re-carries them).
3. **Topic Index** — table of topics with one-line overview + absolute path.
4. **Retrieval hint** — where the context root is and how to reload details
   (`read_files` with absolute path + optional line ranges).

Not-needed details are *not* placed into the prompt; discovery happens via the
topic index.

### 2.6 Extraction contract (LLM)

One incremental LLM call per compaction (same summarizer config resolution and
input-budget projection as agentic compaction — never reprocesses the whole
history, only the messages after the previous summary). The request contains:
existing topic index, recent entry headers of likely-affected topics, the
previous active context, and the serialized *new* messages. The required
response format is parsed and validated deterministically; a malformed
response is a decline (fallback), not silent data loss.

The extractor is an injectable interface (`KlineExtractor`); the default
implementation uses the provider configured via `compaction.summarizer` or the
active provider. Works with any OpenAI-compatible/local model — no proprietary
features required.

### 2.7 Failure safety & recovery

- **Ordering**: originals are fsync-persisted *before* the extraction call.
- **Atomicity**: all file writes use temp-file + `fsync` + rename
  (`writeFileAtomic`).
- **Journal**: each mutation batch is journaled (write-ahead) with full entry
  payloads; a crash between journal and file write is repaired on next open by
  idempotent replay; the journal rotates after clean commits.
- **Locking**: an advisory lock serializes writers (parallel subagent
  consolidation in M2/M3); stale locks are stolen after 60s; a busy store makes
  compaction decline (fallback) rather than corrupt state.
- **Fallback**: any store/extraction failure → existing basic compaction path.
  Cline's baseline reliability is untouched (regression tests cover this).
- **Restart**: everything is file-backed under the session artifacts dir;
  compaction sidecar projection (existing) plus kline files survive restarts;
  references remain valid because the original artifacts are immutable.

### 2.8 Instrumentation

Per compaction, a JSONL record is appended to `kline/metrics.jsonl`:
messages folded/kept, token estimates before/after, original bytes, topics
created/updated, entries written, extraction LLM usage (in/out tokens),
duration. The deterministic benchmark (§4) consumes the same store API. Active
context size is measured with the same token estimator the runtime uses.

---

## 3. Integration points

| Component | Change |
| --- | --- |
| `types/config.ts` | `CoreCompactionStrategy` gains `"kline"`; `CoreCompactionConfig.kline` (storage dir override) |
| `extensions/context/compaction.ts` | Registers the `kline` strategy; agentic+kline (not basic) fall back to basic on failure/decline |
| `extensions/context/kline/*` | New: original-data store, thematic store, extraction, strategy runner |
| `services/telemetry/core-events.ts` | `TelemetryCompactionStrategy` gains `"kline"` |
| `apps/cli` compaction mode | `kline` selectable next to `agentic|basic|off` |
| VS Code / desktop hosts | No change required — they build on `createContextCompactionPrepareTurn` and inherit the new strategy via config |

Opt-in: the default strategy remains `agentic`; `kline` activates via config
(`compaction.strategy: "kline"`, CLI `--compaction-mode kline`) so baseline
behavior is unchanged.

---

## 4. Test strategy

All tests are deterministic (no external model calls); the LLM extraction is
replaced by scripted/deterministic extractors:

- Original store: span persistence, reference minting/validation, restart
  persistence, multi-span ordering.
- Thematic store: topic creation, incremental update, contradiction marking,
  verified/unverified rendering, index maintenance, crash-journal recovery,
  lock behavior, invalid-reference downgrade.
- Extraction parser: valid responses, malformed responses, invalid refs,
  bounded output.
- Strategy (`runKlineCompaction`): end-to-end with injected extractor;
  originals-persisted-before-extraction; multiple successive compactions with
  bounded active-context growth; preserved tail; metadata compatibility;
  failure → decline.
- Wrapper integration: kline strategy failure falls back to basic (existing
  chain, extended).
- Benchmark (`kline-benchmark.test.ts`): synthetic reproducible conversation;
  compares `basic` vs `kline` active-context size across successive
  compactions; verifies retrieval of older details and decision preservation;
  emits a metrics table. A real-LLM benchmark script remains separate
  (`scripts/compact-session.ts --strategy kline`).

---

## 5. Limitations of the first prototype (M1)

- Write-mode subagents are **sequential by policy**: M1 does not add file
  ownership or worktree coordination for parallel writing subagents. The
  thematic store's lock protects the store itself; parallel *writing* agents
  in the project repo remain out of scope (documented for M3).
- The extraction quality depends on the summarizer model; malformed output
  degrades to basic compaction (safe, less knowledge retained).
- No UI yet (worker tabs, memory browser). The data model is UI-ready:
  subagent transcripts already persist separately; topic files/active context
  are plain markdown.
- Topic index discovery is in-prompt only (no embedding search, by design).

## 6. Roadmap

- **M2** — Isolated subagent results: consolidate `spawn_agent` results into
  the thematic store via the same controlled path (consolidator role); compact
  structured result payloads; reference subagent artifacts
  (`kline://original/{subAgentId}/...` already namespaced).
- **M3** — Context-aware orchestration: delegation policy, file-ownership
  rules for parallel writers, worktree integration.
- **M4** — UI: worker tabs, context inspection, memory browser, context
  budgets per agent.

