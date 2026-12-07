# M6 RECOVERY — Arbeitsstand nach Kontextverlust (2026-12-04)

Dieser Report rekonstruiert den M6-Arbeitsstand vollständig aus persistenten
Quellen (Git, Kline-Session-Store, /tmp-Testlogs) nach einem Kontextverlust des
Hauptagenten. Er ist so gehalten, dass die Entwicklung ohne erneute
umfassende Recherche fortgesetzt werden kann.

---

## 1. Ausgangslage und Ziel

**Ziel von M6:** Produktive Integration des Context-Forks als
**Standardstrategie** für die Subagent-Delegation. Die bisherige
Context-Preparation-Pipeline bleibt als alternative Strategie (`package`)
erhalten.

- Worktree: `/home/rom/workspaces/private/cad-m6-context-fork-runtime`
- Branch: `feat/m6-context-fork-runtime`
- Basis: M5, Commit `a2b24497b`
- Der originale, vollständige M6-Auftrag liegt persistiert vor:
  `~/.cline/data/sessions/1796133819462_0m7fg/kline/original/s0002_1796373722419.jsonl`
  (Zeile 282, JSON-Objekt `role:"user"`, Header `# M6 – Context Fork als
  produktive Standardarchitektur`). Dort stehen die verbindlichen
  Architekturentscheidungen, u. a.:

**Verbindliche Architekturentscheidungen (aus dem Originalauftrag):**

1. Zwei Strategien: `fork` (Worker erhält den effektiven Modellkontext des
   Hauptagenten) und `package` (bisherige Context-Preparation-Pipeline).
   **Standard: `fork`.** Auswahl persistent, analog zu den Delegationsmodi.
2. Strategieauswahl unabhängig vom Delegationsmodus (`off`/`auto`/`always`);
   sowohl modellinitiierte als auch erzwungene Delegationen verwenden die
   gewählte Strategie.
3. Kein obligatorischer Context-Preparation-Aufruf bei `fork` — auch **nach
   Compaction** nicht automatisch auf `package` umschalten; Fallback nur bei
   technischen/sicherheitsbezogenen Gründen.
4. Größtmöglicher identischer Modellpräfix für Prompt-Caching; Sicherheits-
   und Berechtigungsgrenzen haben Vorrang.
5. Snapshot-Isolation; bestehende Subagent-Runtime, Persistenz, Resume,
   Agent-Control, Cancel wiederverwenden — **keine zweite Worker-Runtime**.
6. Rückgabe: nur benötigte Ergebnisse + Originalverweise (`cline://`),
   keine vollen Transkripte, keine willkürlichen Zeichenlimits.
7. Kein automatisches Wiederholen ggf. nicht-idempotenter Worker-Aktionen;
   neu gestartete Worker bekommen neuen Snapshot, wiederverwendete behalten
   ihren fortgeschriebenen Kontext.
8. CLI: persistente Strategieeinstellung via `/context-strategy` (Anzeigen/
   `fork`/`package`), Wirkung sofort für neue Delegationen.
9. Tests inkl. Compaction-Identität, Isolation, Persistenz/Resume,
   Delegationsmodi, **echtem Hub-Backend-Pfad**, M3.3-/M4-/M5-Regression,
   E2E mit realem Modell, §9 Performance-Vergleich mit M5-Benchmark.
10. Arbeitsorganisation: nur M6-Worktree, keine Merges/Pushes, logisch
    getrennte Commits, am Ende Build/Typecheck/Unit/E2E/gitleaks.

---

## 2. Aktueller Git-Stand (2026-12-04, Rekonstruktionszeitpunkt)

- Branch: `feat/m6-context-fork-runtime`, **HEAD = `8839c0ec6`**
- **Working Tree komplett sauber** — keine unstaged/staged/untracked Dateien.
- 13 Commits seit `a2b24497b` (linear, keine Merge-Commits):

| Commit | Inhalt |
|---|---|
| `a6a8527fb` | feat(core): context-fork Strategie — forkt den effektiven Elternkontext |
| `6ab600d13` | feat(cli): persistente context-strategy Einstellung + `/context-strategy` |
| `911ca4106` | test(cli): M6-Acceptance-Suites — Fork-Identität, Backend-Parität, Env-Isolation |
| `59d42ec1a` | fix(core): fork-seeded Worker laufen weiter statt neu — Seed bewahren |
| `6ab600654` | feat(core): Fork-Seed-Diagnose (geedete/eltern Nachrichtenzahlen) |
| `006a694c0` | feat(cli): context-strategy-Provenienz in der Delegation-Note |
| `c336d3b49` | test(cli): M6 E2E — Prompt-Submission vor Enter verifizieren |
| `fd642bb26` | test(core): getMessages in spawn-concurrency-Test mocken |
| `fedb2b0b0` | style(cli): biome format |
| `c587d73ca` | test(cli): M6 E2E — eigenen Hub-Daemon vor TUI starten (auto mode) |
| `039838e27` | fix(core): detachter Hub-Daemon-Entry aus `@cline/core` auflösen (gebündelt) |
| `18f04a9a4` | test(core): run-control Agent-Mock als `MessageWithMetadata` typen |
| `8839c0ec6` | test(cli): M6 E2E — M4-Submit-Pattern, Warmup für §7, hub-ensure-Retry |

Geänderte Dateien (23, +2029/−23) — Kern:

- `sdk/packages/core/src/extensions/tools/team/context-fork.ts` (+118, NEU) +
  `context-fork.test.ts` (+197, NEU, 8 Tests)
- `spawn-agent-tool.ts` (+143) / `spawn-agent-tool.test.ts` (+258) —
  Strategieauswahl pro Delegation, Fork-Seeding, Fallback
- `delegated-agent.ts` (+31) / `delegated-agent.test.ts` (+7)
- `spawn-agent-concurrency.test.ts` (+6, Fork-Seed-Inspektion)
- `services/global-settings.ts` (+29) / `global-settings.test.ts` (+35)
- `runtime/host/local/spawn-tool.ts` (+43),
  `runtime/orchestration/session-runtime-orchestrator.ts` (+36)
- `hub/daemon/index.ts` (+18) — Fix `039838e27` (detached entry)
- `apps/cli`: `runtime/delegation/orchestrator.ts` (+16, Provenienz-Note),
  `worker-pipeline.ts` (+15), `slash-command-registry.ts` (+6),
  `command-palette-items.ts` (+17), `local-command-actions.ts` (+46),
  `use-local-command-actions.test.ts` (+108, 4 Tests)
- `apps/cli/src/kline-m6-context-fork.tuistory.e2e.test.ts` (+882, NEU)
- `apps/cli/vitest.m6-context-fork.config.ts` (+20, NEU)

Nicht verändert: bestehende M3.3-/M4-Testfälle außer den beiden
Acceptance-Dateien (dort nur M6-bedingte Anpassungen: `contextStrategy:
"package"`-Pin in M4 mit kommentierter Begründung).

## 3. Session- und Kontextverlauf (Rekonstruktion)

- Session: `~/.cline/data/sessions/1796133819462_0m7fg` (Quelle: CLI,
  Provider `openai-compatible`/`mimo`, Status `running`).
- Enthält den **kompletten** Verlauf: `1796133819462_0m7fg.messages.json`
  (2050+ Nachrichten, unverändert), Compaction-Sidecar
  `…​.compaction.json`, Kline-Store `kline/context/` und Original-Archiv
  `kline/original/s0002_1796373722419.jsonl` (1283 Zeilen).
- Zeitleiste:
  - 12-01: Thread „session-token-display" (abgeschlossen, analyse-only).
  - 12-03 11:50: Vorab-Bestandsaufnahme Branches/Worktrees vor M6.
  - 12-03 14:23: **M6-Auftrag** (Index 281/282).
  - 12-03 14:34–18:54: M6-Implementierung (Phasen A–E), 13 Commits,
    laufende Unit-/E2E-/Typecheck-Läufe, alles durch den Lead-Agenten.
  - 12-03 18:53: **`litellm.ContextWindowExceededError`
    (max. 262144 Tokens)** — die letzte Anfrage der Sitzung scheiterte;
    Turn endete (Index 2028).
  - Über Nacht Pause.
  - 12-04 09:42: **manuelle Kline-Compaction** (siehe §7).
  - 12-04 09:43: „go on" → M4-Rerun-Auswertung.
  - 12-04 09:45: dieser Recovery-Auftrag.

**Keine Subagenten/Teammates wurden während M6 gestartet** (0 Aufrufe von
spawn-/team-Tools; komplettes Werkzeug-Set der Sitzung: `run_commands`,
`editor`, `start_/get_background_command`, `read_files`,
`search_codebase`). Alle Arbeit wurde direkt vom Lead-Agenten ausgeführt.
Es laufen keine aktiven Subagenten. Nicht zu beenden (bewusst am Leben
gelassene) Daemons: LiteLLM-Proxy (`localhost:4000`, Pids 16192/16193,
wird von den E2E-Suites gebraucht), Hub-Daemon Port 25463 (fremder
Worktree `cline-agent-context`), Hub-Daemon Port 39773 (Restlauf der
M4-Acceptance-Suite, `CLINE_DIR=/tmp/kline-m4-delegation-acceptance`).

---

## 4. Abgeschlossene Implementierungen

| # | Baustein | Status | Nachweis |
|---|---|---|---|
| 1 | `context-fork.ts` — Snapshot des effektiven Elternkontexts inkl. Compaction-Sidecar-Projektion, Multimodal, Tool-In-Flight-Handling | fertig | Commit `a6a8527fb`; 8/8 Unit-Tests grün |
| 2 | Strategie `fork` = Default, persistent in global settings | fertig | Commit `6ab600d13`; `global-settings.test` (M6 §7) grün |
| 3 | Strategieauswahl **pro Delegation** (gilt sofort für neue Spawns) | fertig | `spawn-agent-tool.test` „reads the strategy per delegation (§7)" grün |
| 4 | Fork-Seeding: Worker läuft mit geedetem Kontext weiter (kein Reset) | fertig | Commits `59d42ec1a`, `6ab600654`; `spawn-agent-concurrency.test` grün |
| 5 | Fallback `fork → package` nur vor Worker-Ausführung (§5 Klasse 1) | fertig | `spawn-agent-tool.test` „fork failure falls back … before any worker action" grün |
| 6 | `package`-Pfad unverändert (M3.1-Pipeline) | fertig | `spawn-agent-tool.test` „package strategy never attempts a fork" grün |
| 7 | CLI `/context-strategy` (+ Paletten-Eintrag), validiert & persistiert | fertig | `use-local-command-actions.test` (4 Tests) grün; CLI-Unit 1443/1443 |
| 8 | Provenienz-Note (requested/used/warnings) in der Delegations-Note | fertig | Commit `006a694c0` (`orchestrator.ts`) |
| 9 | Beide Delegationspfade (auto-erzwungen + modellinitiiert) nutzen die Strategie — Shared-Codepath `spawnTool.execute` | fertig | Analyse (Sitzungs-Index 370); E2E §1/§2/§7 laufen im auto mode über echte Forks |
| 10 | Fix: detachter Hub-Daemon-Entry bei gebündelter CLI (`hub ensure`) | fertig | Commit `039838e27` (Fund der M6 §8-Suite) |
| 11 | E2E-Suite mit 2 Backends (`for (backendMode of ["local","hub"])`), eigener Hub-Daemon, isolierte `CLINE_DIR`s | fertig | `kline-m6-context-fork.tuistory.e2e.test.ts` (4 Tests × 2 Backends) |

## 5. Testnachweise (persistiert unter `/tmp/m6-*.log`)

### Grün / als Nachweis verwertbar

| Prüfung | Ergebnis | Log |
|---|---|---|
| **M6 E2E final (beide Backends, reales Modell via LiteLLM:4000)** | **EXIT=0 — 6 passed, 2 skipped (8; Skips = `runIf`-Konstrukte §2-hub/§8-local)** | `/tmp/m6-e2e-final5.log` (12-03 18:33) |
| M3.3-Regression (isolated rerun) | **EXIT=0 — 4/4** | `/tmp/m6-m33-rerun.log` |
| M4-Regression (mit M6-Code, `contextStrategy:"package"` gepinnt) | **EXIT=0 — 4/4** | `/tmp/m6-m4-regression.log` (17:52) |
| CLI-Unit (153 Dateien) | **EXIT=0 — 1443/1443** | `/tmp/m6-cli-unit.log` |
| Core-Unit: M6-eigene Tests | keine M6-Datei unter den Failures (`context-fork`, `spawn-agent*`, `delegated-agent`, `global-settings` grün) | `/tmp/m6-core-final-unit.log` |
| Typecheck CLI | **TC_CLI_FINAL2=0** | `/tmp/m6-tc-cli-final2.log` |
| Typecheck Core | nur **vorhandene** `TS2307 bun:test` (`team-child-session-manager.test.ts`) — im M5-Baseline-Lauf identisch | `/tmp/m6-tc-core-final2.log`, `/tmp/m5-typecheck-proper2.log` |
| `build:sdk` (alle Pakete), esbuild, CLI-Build | EXIT=0 | `/tmp/m6-buildsdk2.log`, `m6-esbuild2.log`, `m6-clibuild2.log` |
| **gitleaks über den M6-Diff (`a2b24497b..HEAD`)** | **GITLEAKS_EXIT=0** | `/tmp/m6-gitleaks-full.log` |

E2E-Testinventar (4 Tests × `local`/`hub`):

- §1 „runs the fork without creating any context package" ✓
- §2 „forks the parent context: the worker reads a parent-only secret"
  (`runIf(local)`) ✓
- §7 „reports the productive default fork strategy" ✓ (beide Backends)
- §8 „exercised the real hub backend, not a local-only fallback"
  (`runIf(hub)`) ✓

### Rot / offen oder klassifiziert

| Prüfung | Ergebnis | Einordnung |
|---|---|---|
| Core-Unit Full (final) | 25 failed / 7 Dateien | **Umgebung/Pre-existing, keine M6-Datei** — Details unten |
| M4 Rerun (18:34–18:51) | 3/4 — Fail: idle-Timeout 606s im auto-Mode-Test | **Flake-Verdacht (LLM-Latenz)** — die Suite pinnt Zeile 607 `contextStrategy:"package"`, Fork ist nicht beteiligt |
| M4 Isolated Single-Test (M4_T4, 18:52–18:54) | Fail: `[auto-artifact] condition not met within 120000ms` | **Ergebnis wurde nie analysiert** (Sitzung starb 18:53 am ContextWindowExceeded) — offen |
| hub/server/index.test.ts isolated (18:14) | 18/18 failed | `HubLockHeldError: … /home/rom/.cline/data/locks/hub/owners/hub-96032be7d9fd.json.instance.lock` — **produktiver Hub hält den Lock** (Test greift auf echten `~/.cline`-Pfad zu) |
| gitleaks Vollbaum `--no-git` | 27 Findings | Alle in **vorhandenen** Dateien (docs/api/*.mdx, Test-Fixtures, `cline-session-factory.test.ts`, `hub/server/index.test.ts`, `provider-settings-legacy-migration.test.ts`, gebündeltes `dist/index.js`); **keine** in M6-geänderten Dateien |

Die 7 fehlschlagenden Core-Unit-Dateien (keine davon von M6 geändert):

1. `src/hub/server/index.test.ts` (17) — `HubLockHeldError` (Lock durch
   laufenden produktiven Hub)
2. `src/hub/server/ui-events.test.ts` (4) — derselbe Lock
3. `src/hub/client/managed-hub-build-watcher.test.ts` (2) — Fake-Timer-
   Assertions (`vi.advanceTimersByTimeAsync` → 0 Aufrufe)
4. `src/services/local-runtime-bootstrap.startup.test.ts` (1) — 20s
   Timeout unter starker paralleler Last (Suite dauerte 43s)
5. `src/services/local-runtime-bootstrap.test.ts` (1) — 20s Timeout
   (Suite 162s)
6. `src/extensions/plugin/plugin-sandbox.test.ts` — Sandbox-Timeouts
   (`subprocess-sandbox.ts:395`, `worker-sandbox.ts:336`; 48 skipped)
7. `src/session/team/team-child-session-manager.test.ts` — `TS2307
   bun:test` unter vitest (identisch im M5-Baseline-Typecheck)

**Nicht bewiesen (offen):** ein Baseline-Lauf dieser 7 Dateien auf sauberem
`a2b24497b` wurde nicht ausgeführt. File-Level-Indizien (keine M6-Datei,
Lock-/Timeout-Ursachen) sprechen klar gegen eine M6-Regression.

### Historische Zwischenstände (nicht mehr aktuell, aber nachvollziehbar)

- Erster Core-Unit-Lauf 17:01: 28 failed — davon M6-bedingte (Mock/Typ)
  während der Session behoben (`fd642bb26`, `18f04a9a4`) → final 25.
- E2E-Läufe final1–final4: wechselnde §7/§2/§8-Fails (Provider-, Submit-
  Timing-, hub-ensure-Probleme) → behoben via Commits `c336d3b49`,
  `c587d73ca`, `039838e27`, `8839c0ec6` → **final5 grün**.

## 6. Anforderungsmatrix

| Anforderung | Implementiert | Getestet | Nachweis | Noch offen |
|---|---|---|---|---|
| `fork` = Standardstrategie, persistent | ✓ | ✓ | `global-settings.test`, E2E §7 (beide Backends) | — |
| Worker erhält effektiven Hauptkontext (Systemprompt, Historie, Tools) | ✓ | ✓ | `context-fork.test` (8), E2E §2 (Parent-Secret) | — |
| Kein Prep-LLM-Aufruf bei `fork` | ✓ | ✓ | „skips context preparation"; E2E §1 (kein Package) | — |
| `package` bleibt funktionstüchtig | ✓ | ✓ | „package strategy never attempts a fork"; M4 4/4 | — |
| Fork nach Compaction (Projektion) | ✓ | ✓ (Unit) | „projects the compaction sidecar", „projects a second compaction" | E2E mit echter Compaction fehlt (nur Unit) |
| Fallback nur technisch/sicherheitsbedingt | ✓ | ✓ | „fork failure falls back … before any worker action" | — |
| Strategie unabhängig vom Modus (off/auto/always) | ✓ | ✓ auto (E2E), ✓ package (M4) | E2E auto-Mode + M4-Pin | `always`+`fork` nicht explizit kombiniert getestet |
| `/context-strategy` CLI + Persistenz | ✓ | ✓ | 4 CLI-Tests + Palette | — |
| Bestehende Subagent-Runtime wiederverwendet | ✓ (keine 2. Runtime) | ✓ (bestehende Spawn-Tests grün) | Diff-Struktur (nur Erweiterungen) | — |
| Isolation/Snapshot, kein Parent-Mutation | ✓ | ✓ Unit + M4 | `context-fork.test` deep-clone; M4-Isolationstests | mehrere parallele Forks nur unit-seitig |
| Persistenz/Resume/Cancel/Registry erhalten | ✓ (unverändert) | ✓ M3.3 4/4 | `/tmp/m6-m33-rerun.log` | M6-spezifischer Resume-Neustart-E2E nicht ergänzt |
| Rückgabe mit Originalverweisen, kein volles Transkript | ✓ (Envelope unverändert, Strategy-Note ergänzt) | ✓ implizit (E2E-Ergebnisprüfung) | `orchestrator.ts` Diff | keine explizite Längen-/Trunkierungs-Assertion |
| Kein Auto-Retry nicht-idempoter Aktionen | ✓ | ✓ | §5-Klasse-1-Fallbacktest (vor Worker-Aktion) | — |
| **Tatsächlicher Hub-Backend-Pfad getestet** | ✓ | ✓ (§8) | E2E final5, `startOwnHub`, Commit `039838e27` | `HubRuntimeHost` hat **keinen `subAgents`-Control-Service** (vorhandene Lücke, im Testkommentar dokumentiert) — Fork-Identitätsbeweis läuft deshalb nur auf `local` |
| M3.3-/M4-/M5-Regression | ✓ | ✓/teilweise | M3.3 4/4, M4 4/4 (dann 2 Timeout-Flakes) | M4-Stabilität (Rerun), M5-Benchmark-Harness nicht neu gelaufen |
| E2E mit realem Modell | ✓ | ✓ | final5 via LiteLLM:4000 | — |
| **§9 Performance-Vergleich mit M5** | Basistabelle extrahiert | **nein** | M5-Baseline: `git show feat/m5-context-fork-experiment:apps/cli/src/experiments/M5-FINDINGS.md` (F: prep 0,0s überall, CacheRead z. T. 103k vs. 7k, uncached 7,7k vs. 169,8k) | **M6-Benchmark-Lauf mit produktiver Fork-Implementierung fehlt** (`apps/cli/src/experiments/m5-fork-benchmark.ts --variant F\|B`) |
| Build/Typecheck/Unit/E2E/gitleaks vor Abschluss | ✓ | ✓ | siehe Tabelle §5 | Core-Unit-Baseline-Klassifikation; Phase-F-Bericht |

## 7. Kontextverlust — Analyse

**Was passiert ist:**

- Auslöser: 12-03 18:53 `litellm.ContextWindowExceededError` (max.
  262144 Tokens) nach 2028 Nachrichten / 3 Tagen Dauerbetrieb. Der Turn
  starb; danach über Nacht Pause.
- 12-04 09:42: **eine** manuelle Compaction mit **Strategie `kline`**
  (hierarchical memory), metrisch in `kline/metrics.jsonl`:
  `messagesFolded: 1283, messagesKept: 744, tokensBefore: 1.527.474,
  tokensAfter: 436.273, topicsCreated: 1, entriesWritten: 4,
  extractionInputTokens: 1.279, mode: "manual"`.
- Ergebnis der Fold-Stufe: ältere 1283 Nachrichten → Original-Archiv
  `kline/original/s0002_1796373722419.jsonl` (**vollständig erhalten,
  kline://-Referenzen auflösbar**); modell-sichtbares Fenster = Anker-
  Nachricht (Job-Notification 17:01) + `SYSTEM_NOTICE`-Zusammenfassung
  (aktionstrichtend: gelesene Dateien/Befehle) + Nachfolge-Nachrichten.
- **Verlust ist reiner Active-Context-Verlust, kein Datenverlust:**
  - Der Originaleintrag (M6-Auftrag) steht unverändert im Archiv
    (Zeile 282) und in `messages.json`.
  - Architekturentscheidungen, Phasenstatus, Testmatrix und die
    M4-Analyse („Suite pinnt Zeile 607 `package`") standen nur im
    Modellkontext und in der `SYSTEM_NOTICE`-Aktionenliste — sie wurden
    **nicht** in den Kline-Store extrahiert.
  - Der Kline-Store wurde formal korrekt genutzt, lieferte aber zu
    wenig: die Extraktions-LLM erhielt nur **1.279 Input-Tokens** → nur
    4 Topic-Einträge; `kline/context/active-context.md` ist **veraltet**
    (beschreibt noch den „E2E2 5 failed"-Stand, obwohl final5 später
    grün war); Topic `m6-context-fork-tests` enthält 3 Einträge, davon
    1 als `verified=false` offene Frage, die inzwischen beantwortet ist.
- Kein zweiter Compaction-Eintrag nach der Recovery; `messages.json`
  blieb über den ganzen Zeitraum vollständig (aktuell 2050+ Nachrichten).
- Bewertung: Kline-Infrastruktur arbeitete wie spezifiziert (Archiv,
  Topics, Metriken). Die Schwachstelle ist **nicht die Compaction-Logik**,
  sondern (a) die dünne Extraktion (zu kleines Extraktions-Fenster) und
  (b) dass M6-Arbeitsergebnisse während der Laufzeit nie in den
  persistenten Store geschrieben wurden (Binding Decisions o. ä.).
  **Keine Änderung an der Compaction-Implementierung vorgenommen.**

**Mechanismus des „verlorenen" Arbeitsstands nach der Compaction:** Die
`SYSTEM_NOTICE`-Zusammenfassung ist eine Aktionsliste (Dateien/Befehle),
keine Entscheidungs-/Ergebnisliste. Wer danach ohne Zugriff auf
`messages.json`/Git weiterarbeitet, sieht nur noch „was gemacht wurde",
nicht „was festgestellt wurde/verbleibt" — daher die doppelte Aufarbeitung
(u. a. erneute M4-Analyse nach „go on").

### 7.1 Extraktions-Stellglied (Code-Nachweis, 2026-12-07)

Der Befund „zu kleines Extraktions-Fenster" ist im Code nachvollziehbar. Die
Kette, die den Extraktions-Input bestimmt:

1. `kline-compaction.ts` → `resolveSummarizerConfig({ activeProviderConfig, summarizer })`.
   Wird ein `summarizer` konfiguriert (Provider/Modell für die Extraktion), wird
   dessen `knownModels`/`modelInfo` aus `summarizer.providerConfig` übernommen —
   ein **explizit gesetzter Summarizer ohne gepflegte Limits** liefert also
   keine Grenze.
2. `resolveProviderMaxInputTokens(summarizerProviderConfig)` fragt in dieser
   Reihenfolge: `providerConfig.maxInputTokens` → `modelInfo.maxInputTokens` →
   `knownModels[modelId]`. Findet es nichts, greift `?? MIN_KLINE_INPUT_TOKENS`.
3. `MIN_KLINE_INPUT_TOKENS = 1_024` ist ein **Floor, kein Ziel**: er verhindert
   einen leeren Prompt, begrenzt aber nichts nach oben.
4. `availableInputTokens = max(MIN_KLINE_INPUT_TOKENS, summarizerInputLimit - promptOverheadTokens)`.
   Bei **fehlender** Summarizer-Grenze ist `summarizerInputLimit = 1_024`,
   der Overhead (`KLINE_SYSTEM_PROMPT + topicIndex + recentEntries`) frisst
   diesen Wert auf, und `availableInputTokens` bleibt bei **1.024**.
5. `buildBudgetProjection({ targetTokens: availableInputTokens, ... })` bzw. als
   Fallback `fitMessagesToTokenBudget(newMessagesToFold, availableInputTokens, ...)`
   schneidet die Fold-Menge auf genau dieses Budget — **behalten werden die
   neuesten** Nachrichten, die noch hineinpassen (ältere sind im
   `kline/original/…jsonl` archiviert, gehen also nicht dauerhaft verloren).

**Das erklärt die gemessenen `extractionInputTokens: 1.279` fast exakt:** der Wert
kommt aus dem `usage`-Rückgabewert des Extractor-Interface, und der Default-
Extractor (`createDefaultKlineExtractor`) setzt dort
`inputTokens: estimateTokens(prompt.length)` — System-Prompt + Topic-Index +
Recent-Entries + der auf das Budget geschnittene Fold-View. 1.279 Tokens ≈ 1.024
Budget + Overhead. Es ist **kein** vom Provider gemeldeter Usage-Wert, sondern
eine lokale Schätzung der Prompt-Größe. Die Extraktion sah also faktisch nur
~1 KB der 1.283 zu foldenden Nachrichten, deren Masse laut
`originalChars` 1,5 Mio. Tokens (geschätzt) entsprach.

Nachprüfbar mit:
`git -C . grep -n 'MIN_KLINE_INPUT_TOKENS\\|availableInputTokens\\|inputTokens: estimateTokens' -- sdk/packages/core/src/extensions/context/kline-compaction.ts`

**Ursache, präzise:** nicht die Compaction-Logik, sondern **ein fehlendes
Limit am Summarizer-Modell**. Ist die Summarizer-Grenze bekannt (z. B. weil
derselbe Provider mit `knownModels`/`maxInputTokens` genutzt wird — ab M7 via
LiteLLM-`/model/info`), wächst das Extraktions-Fenster auf
`summarizerInputLimit - promptOverheadTokens` und die Extraktion sieht Größen-
ordnungen mehr Material. Der 1.024-Floor ist damit unkritisch; er wird nur
dann zum de-facto-Deckel, wenn die Grenze unbekannt ist.

**Offene Frage, ehrlich benannt:** Das gemessene `tokensBefore: 1.527.474` gegen
einen `context_window: 262.144` zeigt, dass in dieser Sitzung die Token-Buch-
haltung **nicht** gegen eine Window-Grenze normalisiert war (offenbar die
kumulierte Transkript-Masse über mehrere Segmente, nicht ein einzelner Request).
Diese Größe ist nicht als einzelner Request plausibel; sie ist als
*kumulative* Zahl über die Fold-Einheit zu lesen. Eine Aussage „die Session lief
1,5 Mio. Tokens in einem Request" wäre aus den Metriken **nicht** belegt und
wird hier nicht behauptet.

**Konsequenz für M7 (kein Architektur-Eingriff):** Der Fix ist nicht „zweite
Memory-Architektur", sondern sicherzustellen, dass
`resolveProviderMaxInputTokens(summarizerProviderConfig)` auch für den
Summarizer einen **verifizierten** Wert liefert. Genau dafür sorgt Phase 1:
Die LiteLLM-Metadaten fließen über `knownModels` in denselben Resolver, ohne
dass `kline-compaction.ts` angepasst werden muss. Kein Code in dieser
Untersuchung geändert.

**Messung des Stellglieds** (`resolveProviderMaxInputTokens` direkt aufgerufen,
Overhead 255 Tokens angenommen):

| Summarizer-Konfiguration | `summarizerInputLimit` | `availableInputTokens` |
|---|---|---|
| kein Limit bekannt (M6-Fall) | 1.024 | **1.024** |
| LiteLLM-Metadaten in `knownModels` (`maxInputTokens: 240_000`) | 240.000 | **239.745** |
| explizit `maxInputTokens: 180_000` | 180.000 | **179.745** |

Das Fenster wächst um **~234×**, sobald eine verifizierte Grenze vorhanden ist —
und exakt dieser Weg wird durch Phase 1 befüllt. Der `MIN`-Floor bleibt als
Schutz für den Fall „gar keine Information" erhalten.

**Nicht** angefasst (bewusst): `MIN_KLINE_INPUT_TOKENS`, die Fold-Auswahl-
Reihenfolge, das Archivformat, die `SYSTEM_NOTICE`-Struktur. Eine Erweiterung
der `SYSTEM_NOTICE` um verbleibende Entscheidungen/Nächste-Schritte ist eine
eigene, separat abzuwägende Änderung (hier nur als Option notiert).

---

## 8. Persistierte Verweise (für die Fortsetzung)

- Session (vollständig): `~/.cline/data/sessions/1796133819462_0m7fg/`
  - `1796133819462_0m7fg.messages.json` — vollständiger Verlauf
  - `kline/original/s0002_1796373722419.jsonl` — M6-Auftrag in Zeile 282;
    vor-Compaction-Analyse (Architektur-Entscheidungen in den
    Assistant-Thinking-Blöcken ab ~Zeile 300)
  - `kline/context/{active-context.md,index.md,state.json,topics/}` —
    Kline-Store (Teilstand, veraltet)
  - `1796133819462_0m7fg.compaction.json`, `kline/metrics.jsonl` —
    Compaction-Nachweis
- Testlogs: `/tmp/m6-*.log` (Tabelle §5), gitleaks `/tmp/gl-final.log`,
  `/tmp/m6-gitleaks-full.log`
- Test-CLINE_DIRs: `/tmp/kline-m6-fork-hub`, `/tmp/kline-m6-fork-local`,
  `/tmp/kline-m33-acceptance`, `/tmp/kline-m4-delegation-acceptance`
- M5-Baseline: Worktree `cad-m5-fork-experiment` (`a2b24497b`),
  `git show feat/m5-context-fork-experiment:apps/cli/src/experiments/M5-FINDINGS.md`,
  Harness `apps/cli/src/experiments/m5-fork-benchmark.ts` (im M6-Baum
  vorhanden, unverändert)
- M5-Klon für Baseline-Checks: `/tmp/m5b` (tsc-Vergleichsläufe)
- Docs: `docs/kline/architecture.md`, `docs/kline/m3-3-acceptance.md`

## 9. Bekannte Fehler / Einschränkungen

1. **`HubLockHeldError` in Unit-Tests**: Tests greifen den echten
   `~/.cline/data/locks/hub/`-Lock an; ein laufender produktiver Hub
   macht 21 Tests rot. Umgebungsproblem, kein M6-Defekt.
2. **M4-auto-Mode-Timeouts** (606s idle / 120s auto-artifact) bei
   gepinnter `package`-Strategie — Latenz-/Provider-Flake im Verdacht,
   nicht abschließend geklärt.
3. **`HubRuntimeHost` ohne `subAgents`-RPC** („Sub-agent control service
   is not available") — vorhandene Lücke aus vor M6; deshalb läuft der
   Fork-Identitätsbeweis nur auf `local`, die Hub-Suite prüft
   Ausführungspfad + §8 separat. Kein M6-Regression.
4. **TS2307 `bun:test`** in `team-child-session-manager.test.ts` unter
   `tsc -p tsconfig.dev.json` — vorhandener Baseline-Stand (identisch im
   M5-Vergleich).
5. **gitleaks-Vollbaum 27 Findings** in vorhandenen Dateien (Docs-Fixtures,
   Test-Keys, dist-Bundle) — M6-Diff selbst ist sauber.
6. E2E-Logs unter Non-TTY puffern teilweise (Einzel-✓-Zeilen können
   fehlen); Ergebniszahlen (`Tests …`) sind zuverlässig.

---

## 10. Fortsetzungsplan (Reihenfolge)

**Bereits abgeschlossen:** Phasen A–D vollständig (Fork-Strategie,
Persistenz/CLI, Fehlerbehandlung/Fallback, Isolation), großtenteils Phase E
(E2E final5 grün, M3.3/M4 grün, Typechecks, Builds, gitleaks-M6-Diff).

**Offene Aufgaben:**

1. **M4-Stabilitätsverifikation** (Teil von Phase E): Den auto-Mode-Test
   ohne parallele Last erneut laufen lassen (Setup aus
   `/tmp/m6-m4-test4.log` reproduzieren). Bei erneutem Timeout: Auto-
   Artifact-Log des Testlaufs prüfen (Provider-Latenz vs. echter
   Regress). *Nicht vergessen: Das Ergebnis des letzten Isolated-Runs
   (18:54, EXIT=1) wurde nie ausgewertet.*
2. **Core-Unit-Baseline**: Die 7 fehlschlagenden Dateien auf sauberem
   `a2b24497b` (z. B. `/tmp/m5b` oder frischer Worktree) isoliert laufen
   lassen → Klassifikation pre-existing/Umgebung final belegen.
   Erwartung: identische Fails (Lock/Timeout/TS2307).
3. **§9 Performance-Vergleich** (einzige komplett offene Anforderung):
   `bun apps/cli/src/experiments/m5-fork-benchmark.ts --variant F …`
   gegen die produktive Implementierung, Vergleich mit der
   M5-FINDINGS-Tabelle (Reps ggf. reduzieren; LiteLLM:4000 läuft).
4. **Optional**: E2E-Kurzlauf (`vitest.m6-context-fork.config.ts`) gegen
   HEAD zur HEAD-Bestätigung — der grüne Lauf (18:33) lief auf dem
   identischen Working Tree, die Commits danach waren nur Staging.
5. **Phase F — Abschlussbericht** schreiben (Architektur, Änderungen,
   Testergebnisse, Performance, Einschränkungen) — dieser Recovery-Report
   ist die Datengrundlage; ein kompakter M6-Abschlussbericht in
   `docs/kline/` steht noch aus.
6. **Kline-Store nachziehen** (Empfehlung, optional): Topic
   `m6-context-fork-tests` und `active-context.md` mit dem aktuellen Stand
   aktualisieren, damit eine erneute Compaction nicht wieder in den
   „E2E2 5 failed"-Stand zurückfällt.
7. **Für jeden Testlauf**: `bun run build:sdk` (SDK-Dist), Env-Sentinale
   (`CLINE_RUN_AS_HUB_DAEMON` u. a.) bei CLI-Tests scrubben, bestehende
   Hub-Daemons/LiteLLM nicht beenden.

**Nicht mehr anfassen:** die 13 Commits `a2b24497b..8839c0ec6` (Tree ist
sauber), die grünen E2E-/Regressionsergebnisse; keine erneute
Implementierung bereits fertiger Arbeit; keine Commits/Rebases/Pushes
ohne ausdrücklichen Auftrag.





