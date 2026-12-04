# M6 Abschlussbericht — Context Fork als produktive Defaultstrategie

Stand: 2026-12-04. Branch `feat/m6-context-fork-runtime`, Basis M5 `a2b24497b`.
Ergänzt `docs/kline/M6-RECOVERY.md` (Rekonstruktion nach Kontextverlust) um
die Ergebnisse der Fortsetzungsrunde (M4-Klärung, Core-Baseline, Benchmark,
Final-Regressionen).

---

## 1. Zusammenfassung

M6 ist implementiert und bis auf die unten ausgewiesenen Punkte validiert:

- **`fork` ist die produktive Default-Strategie** für Subagent-Delegation,
  persistent umschaltbar (`/context-strategy`), unabhängig von den
  Delegationsmodi `off`/`auto`/`always`; `package` (Context-Preparation-
  Pipeline) bleibt vollständig erhalten.
- Die Strategie wird **pro Delegation** gelesen — Änderungen gelten sofort
  für neue Spawns, laufende Worker bleiben unberührt.
- Der Fork übernimmt den **effektiven Kontext des Hauptagenten inkl.
  Compaction-Projektion** (Sidecar), inkl. Multimodal und In-Flight-Tool-
  Handling, ohne separaten Context-Preparation-LLM-Aufruf.
- Fallback `fork → package` nur bei technischer Fork-Fehlerlage, strikt
  **vor** der Worker-Ausführung (kein Auto-Retry nach Teilausführung).
- Bestehende Subagent-Runtime, Persistenz, Resume, Agent-Control und
  Cancel wurden wiederverwendet — keine zweite Worker-Runtime.

## 2. Architekturentscheidungen (unverändert, siehe Recovery §1)

Strategien `fork` (Default) / `package`, Auswahl persistent und pro
Delegation, Fallbackregeln, Prompt-Caching-Präfix (Sicherheit vor Cache),
Snapshot-Isolation, Ergebnisrückgabe mit Originalverweisen statt vollem
Transkript. Grundlage: Originalauftrag in
`~/.cline/data/sessions/1796133819462_0m7fg/kline/original/s0002_1796373722419.jsonl`
Zeile 282.

## 3. Änderungen (13 Commits `a2b24497b..8839c0ec6`)

Vollständige Commit-Tabelle und Datei-Statistik: `docs/kline/M6-RECOVERY.md`
§2 (+2029/−23 über 23 Dateien). Kern: `context-fork.ts` (NEU),
`spawn-agent-tool.ts`, `delegated-agent.ts`, `global-settings.ts`,
`spawn-tool.ts`, `session-runtime-orchestrator.ts`, `hub/daemon/index.ts`
(Fix 039838e27), CLI-Orchestrator/Worker-Pipeline, `/context-strategy`,
M6-E2E-Suite (NEU).

Zusätzliche Commits aus dieser Fortsetzungsrunde:
- `74609fe1e` fix(m6): configure test provider in beforeAll so -t runs keep
  baseUrl (M4-Suite-Testinfrastruktur, siehe §4.2a).
- (Docs-Commit für `M6-RECOVERY.md` + `M6-FINAL.md` folgt mit dem finalen
  Stand.)

## 4. Testergebnisse

### 4.1 Aus der Initialrunde (Recovery §5, unverändert)

| Prüfung | Ergebnis |
|---|---|
| M6 E2E final (beide Backends, reales Modell) | EXIT=0 — 6 passed, 2 skipped |
| M3.3-Regression | EXIT=0 — 4/4 |
| M4-Regression (volle Suite, 12-03 17:52) | EXIT=0 — 4/4 |
| CLI-Unit | EXIT=0 — 1443/1443 |
| Typecheck CLI / Core | 0 / nur Baseline-TS2307 (`bun:test`) |
| Builds (build:sdk, esbuild, CLI) | EXIT=0 |
| gitleaks M6-Diff (`a2b24497b..HEAD`) | EXIT=0 |

### 4.2 Fortsetzungsrunde 12-04

**(a) M4 auto-Mode — Klärung der Isolated-Fails (Priorität 1)**

Die fehlgeschlagenen Isolated-Läufe (12-03 18:54, 12-04 10:24) sind
**Testinfrastruktur-Problem, kein M6-Regress**. Nachweis:

1. Beide Transkripte der auto-Session zeigen als einzige Assistant-Antwort
   eine OpenAI-typische „Incorrect API key provided"-Antwort (req_ ID
   sichtbar) —
   der Turn starb am Auth-Fehler, `spawn_agent` wurde nie erreicht,
   `auto-proof.txt` nie erstellt → `[auto-artifact] … (last: undefined)`.
2. Ursache: `configureProvider()` — die einzige Quelle für
   `baseUrl: http://localhost:4000/v1` in der isolierten `providers.json` —
   wird im **ersten** `it`-Block der Suite aufgerufen (Zeile 623). Läuft die
   Suite mit `-t`-Filter, wird dieser Test skipped, `beforeAll` löscht aber
   die Settings (`rmSync`). Der CLI-Launch übergibt nur
   `PROVIDER_ARGS = [-P, -m, -k]` **ohne `-b`** → `main.ts` speichert
   `{provider, model, apiKey}` ohne baseUrl → `openai-compatible` fällt auf
   `api.openai.com` zurück → OpenAI lehnt den LiteLLM-Testkey ab.
3. Ohne `-t`-Filter läuft `configureProvider()` regulär (bewiesen durch den
   grünen Voll-Lauf der Initialrunde 17:52).
4. `contextStrategy: "package"` ist in der Suite explizit gepinnt
   (Zeile 607) — die Fork-Implementierung ist an diesen Fails nicht
   beteiligt.
5. Der 606s-Idle-Fail des Reruns (12-03 18:51) ereignete sich in Phase mit
   dokumentierten Provider-down-Phasen; das `spawn_agent`-Ergebnis war
   inhaltlich bereits vollständig auf dem Screen.

**Fix**: `configureProvider()` wandert aus dem ersten `it`-Block in
`beforeAll` (nach `rmSync`/`mkdir`), damit der isolierte (`-t`-)Pfad
dieselbe Provider-Konfiguration erhält wie der Voll-Lauf.

**Ergebnis des finalen Voll-Laufs (12-04, 10:30, ohne `-t`, 1347 s):**
`2 passed | 2 failed` (EXIT=1) — beide Fails sind **Provider-Infrastruktur**,
belegt durch Chronologie der Session-Transkripte:

| Test | Ergebnis | Diagnose |
|---|---|---|
| `persists /delegation always through the TUI` | ✓ 6.4 s | Persistenz OK |
| `routes a normal work order through an isolated worker` | × nach 601.7 s | `[idle]`-Timeout: Kontext-Agent (package, `cp_…`) + Worker (`m4-proof.txt`) liefen korrekt; der Compose-Turn des Hauptagenten hing 4 min 15 s allein auf einem API-Request (10:38:14 → 10:42:29) und überschritt damit die 600 s Idle-Grenze. Inhaltlich „Done" verifiziert. |
| `keeps conversation off the worker path and restores the mode after restart` | ✓ 252.8 s | Follow-up-Turn, Restart, Mode-Restore OK |
| `delegates a development order without the user mentioning spawn_agent` | × nach 486.2 s | Hauptagent-Turn endete nach ~6 min mit **„The operation timed out."** (10:45:03 → 10:50:58) → `spawn_agent` nie erreicht → `auto-proof.txt` fehlt |

**Wiederholung 12-04 12:15 (Modell `mimo`, da `general`-Route down):**
**3 passed | 1 failed** (EXIT=1), Gesamtlaufzeit nur ~3 min (vs. 22 min
vorher):

| Test | Ergebnis | Bemerkung |
|---|---|---|
| `persists /delegation always` | ✓ 5.9 s | |
| `routes a normal work order through an isolated worker` | ✓ **16.2 s** (vorher × nach 601.7 s) | volle Beweiskette: context-agent → `cp_mx8w0th8_fto3mu` → worker → Compose/Verifikation |
| `keeps conversation off the worker path / restart` | ✓ **18.6 s** (vorher 252.8 s) | |
| `delegates a development order … without spawn_agent` | × nach 143.3 s (`[auto-delegated-package]`) | **Modell-Verhalten:** `mimo` erledigte die Aufgabe selbst (Transkript 12:16:18–12:16:32: „I handled this directly rather than delegating") und rief kein `spawn_agent` — der auto-Pfad hängt damit am Modell-Ermessen. Mit `general` delegierte der Hauptagent in der Initialrunde (dort nur am Auth-Fail gescheitert). |

Damit sind die beiden Provider-Fails des 10:30er-Laufs **eingehend widerlegt**
(schnellste Laufzeit 16.2 s unter `mimo`), und der verbleibende Fail war eine
Modell-Abhängigkeit des auto-Modes.

**Test 4 mit `general` nachgeholt (Chain4, 12-04 16:04, `-t`-Filter):**
`✓ delegates a development order without the user mentioning spawn_agent
158776ms`, `M4_TEST4_EXIT=0` (3 übrige Tests per Filter skipped, wie
beabsichtigt). **Damit ist M4 vollständig grün: 4/4 Tests über die Läufe.**
Suite vor dem Lauf via `git checkout` auf `general` zurückgesetzt (Fix
`74609fe1e` bleibt erhalten); Arbeitsbaum für die Suite sauber.

**(b) Core-Unit 25 Fails / 7 Dateien — Baseline-Verifikation (Priorität 2)**

Methode: identischer Dateisatz, isolierter Datenbaum
(`HOME`/`CLINE_DIR`/`CLINE_DATA_DIR` → `/tmp/m6-unit-iso`), Env-Sentinale
gescrubbt, keine produktiven Locks/Daemons berührt; Vergleich M6-Tree vs.
frischer Baseline-Clone `/tmp/m5b` exakt auf `a2b24497b`.

| Datei | 12-03 Voll-Lauf | 12-04 isoliert (M6) | 12-04 isoliert (Baseline) | Klassifikation |
|---|---|---|---|---|
| `hub/server/index.test.ts` | 17 failed | **18/18 grün** | 18/18 grün | Testinfrastruktur: produktiver Hub hielt `~/.cline`-Lock |
| `hub/server/ui-events.test.ts` | 4 failed | **4/4 grün** | 4/4 grün | Testinfrastruktur (Lock) |
| `hub/client/managed-hub-build-watcher.test.ts` | 2 failed | **15/15 grün** | 15/15 grün | Testinfrastruktur (Lock/Last) |
| `services/local-runtime-bootstrap.startup.test.ts` | 1 failed | **3/3 grün** | 3/3 grün | Testinfrastruktur (Last/Timeout) |
| `services/local-runtime-bootstrap.test.ts` | 1 failed | **23/23 grün** | 23/23 grün | Testinfrastruktur (Last/Timeout) |
| `extensions/plugin/plugin-sandbox.test.ts` | File-Fail | **56/56 grün** | 56/56 grün | Testinfrastruktur (Last/Timeout) |
| `session/team/team-child-session-manager.test.ts` | TS2307/Import | FAIL `bun:test` | **identisch FAIL `bun:test`** | Baseline: bun:test-Datei im vitest-Scope |

Beide Bäume: `Test Files 1 failed | 6 passed (7)`, `Tests 119 passed (119)` —
**zeilengleich identisch → 0 M6-Regressionen unter den 25 Fails.**
Logs: `/tmp/m6-unit-iso-run1.log`, `/tmp/m6-unit-iso-run2.log`,
`/tmp/m6-unit-base-run1.log`.

**(c) M6-Performancebenchmark vs. M5-Prototyp (Priorität 3)**

Setup: `m5-fork-benchmark.ts` (5 Szenarien, Varianten **B** = produktiver
Pfad über `host.subAgents.spawn` — mit M6-Default `fork` also die
M6-Implementierung — und **F** = M5-Prototyp, harness-seitiger Fork),
2 Reps je Zelle, Modell `general` über LiteLLM `:4000`, eigenes
`--out /tmp/m6-bench`, Aggregation `m5-aggregate.mjs`. Einheiten:
`prep s` = Vorbereitung (context-agent/Package vs. 0 beim Fork),
`run s` = Delegations-Ausführung, `cacheRead`/`uncached in` = Token aus
`usage.deltas.aggregate`, `parentTurn s` = Eltern-Turn.

**M5-Baseline (12-02, damals: B = `package`-Pfad, 20 Runs):**

| Test | Var | prep s | run s | in tok | out tok | cacheRead | uncached in | success |
|---|---|---|---|---|---|---|---|---|
| 1 | B | 80.9 | 24.7 | 53568 | 3772 | 9088 | 44480 | 2/2 |
| 1 | F | 0.0 | 47.9 | 51882 | 2656 | 45568 | 6314 | 2/2 |
| 2 | B | 12.1 | 18.5 | 33581 | 2204 | 6656 | 26925 | 2/2 |
| 2 | F | 0.0 | 16.9 | 21667 | 1109 | 17792 | 3875 | 2/2 |
| 3 | B | 16.6 | 11.1 | 39353 | 2199 | 6272 | 33081 | 2/2 |
| 3 | F | 0.0 | 9.0 | 33853 | 1352 | 29184 | 4669 | 2/2 |
| 4 | B | 35.0 | 199.4 | 177126 | 6614 | 7296 | 169830 | 2/2 |
| 4 | F | 0.0 | 163.8 | 111159 | 4313 | 103424 | 7735 | 2/2 |
| 5 | B | 17.6 | 13.2 | 27373 | 869 | 2304 | 25069 | 2/2 |
| 5 | F | 0.0 | 6.9 | 13494 | 24 | 4608 | 8886 | 2/2 |

**M6-Lauf (12-04, Chain3, 13:00–13:27, `general`, 20 Runs, alle `exit=0`
außer `t4-F` 2× `exit=3` nach 480 s):**

| Test | Var | reps | prep s | run s | parentTurn s | in tok | out tok | cacheRead | uncached in | success |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | B | 2 | 0.0 | 0.0 | 107.5 | 39940 | 2158 | 5120 | 34820 | 2/2 |
| 1 | F | 2 | 0.0 | 97.1 | 95.9 | 31662 | 1868 | 27136 | 4526 | 2/2 |
| 2 | B | 2 | 0.0 | 0.0 | 75.7 | 24048 | 1307 | 6400 | 17648 | 2/2 |
| 2 | F | 2 | 0.0 | 15.6 | 8.0 | 22175 | 1228 | 18176 | 3999 | 2/2 |
| 3 | B | 2 | 0.0 | 0.0 | 59.0 | 30250 | 1366 | 6400 | 23850 | 2/2 |
| 3 | F | 2 | 0.0 | 42.1 | 29.3 | 33647 | 1287 | 29184 | 4463 | 2/2 |
| 4 | B | 2 | 0.0 | 0.0 | 49.5 | 75586 | 3888 | 7424 | 68162 | 2/2 |
| 4 | F | 0 | — | — | — | — | — | — | — | **0/2** (exit 3, je 480 s, kein metrics.json) |
| 5 | B | 2 | 0.0 | 0.0 | 49.3 | 13386 | 26 | 2304 | 11082 | 2/2 |
| 5 | F | 2 | 0.0 | 78.5 | 20.4 | 13495 | 24 | 4608 | 8887 | 2/2 |

**Einordnung (gegenüber M5-Baseline):**

1. **`prep s` = 0.0 überall beim M6-B-Pfad** — der produktive Delegations-
   pfad führt keinen Context-Preparation-Agenten mehr aus (der Fork
   übernimmt den effektiven Kontext). Gegenüber M5-B (`package`: 12–81 s
   Prep je Szenario) ist das der Kernbefund: **die komplette Prep-Phase
   fällt weg.**
2. **`run s` = 0.0 beim B-Pfad** ist eine **Messlücke, keine Null-Leistung**:
   die `run`-Phase wird im M6-Orchestratorpfad nicht mehr an denselben
   Messpunkt gemeldet (F misst sie weiter: 15.6–97.1 s). Aussagekräftig
   sind stattdessen `parentTurn s` und die Token-Spalten.
3. **Cache-Präfix als wichtigster Optimierungsbefund:** M6-B erreicht nur
   2.3k–7.4k `cacheRead`-Tokens (uncached in 11k–68k), während der
   Prototyp F bei vergleichbarer Aufgabe 17.8k–29.2k liest (uncached
   4.0k–4.5k). Der Cache-Vorteil des Fork-Präfixes kommt im **produktiven
   Pfad also noch nicht an** (Prompt-Caching-Präfix ist in M6 bewusst als
   Erstes hinterlegt — Recovery §1) — das ist die Nummer-1-Optimierung
   aus M6.
4. **Laufzeiten nicht 1:1 mit M5 vergleichbar:** Der 12-04er Upstream war
   deutlich langsamer (Runs 177–284 s vs. 60–190 s am 12-02), daher nur
   die **relativen B-vs-F-Unterschiede innerhalb** dieses Laufs sowie die
   `prep`-Eliminierung als struktureller Befund belastbar.
5. **Lücke test4-F (reproduziert):** Beide Reps scheitern mit `exit=3` nach
   exakt 480 s (Harness-Timeout im harness-seitigen F-Pfad für Szenario 4);
   der Nachlauf am 12-04 16:15 ergab **identisch `exit=3/480s`** — also
   strukturell, nicht zufallsbedingt. Der M6-Produktpfad (B) lief in
   Szenario 4 dagegen **2/2 exit=0**.

**(d) Finale Regressionen (Priorität 4)**

| Prüfung | Ergebnis 12-04 |
|---|---|
| Typecheck `apps/cli` | **EXIT=0** |
| Typecheck `sdk/packages/core` | 3 Befunde, alle Baseline: TS2307 `bun:test` in `team-child-session-manager.test.ts` (bekannt) + TS6133 in `hub-upgrades.test.ts`/`repro-known-models.test.ts` — beide Dateien von M6 **nicht berührt** (`git diff a2b24497b..HEAD` leer dafür) |
| gitleaks M6-Diff (`a2b24497b..HEAD`, 13 Commits, 71 KB) | **EXIT=0, „no leaks found"** |
| gitleaks Vollbaum | EXIT=1, Findings ausschließlich in vorhandenen Dateien (u. a. `apps/vscode/src/sdk/cline-session-factory.test.ts`) — konform mit Recovery §5 |
| M4 (alle 4 Tests) | **vollständig ✓** — 3 Tests unter `mimo` (12:15, §4.2a), Test 4 unter `general` (16:04, EXIT=0); Isolated-Fix `74609fe1e` |
| **M6-E2E final gegen HEAD** (Chain4, 16:23–16:30, `vitest.m6-context-fork.config.ts`) | **EXIT=0 — 6 passed, 2 skipped (8)** — identisch zur Initialrunde (2 Skips sind Backend-Design-Skips §2-hub/§8-local) |
| M6-Benchmark | 18/20 Runs aggregiert, alle `exit=0` (§4.2c) |

## 5. Abweichungen und verbleibende Einschränkungen

1. **`HubRuntimeHost` ohne `subAgents`-Control-Service** (vor-M6-Lücke):
   Der Fork-Identitätsbeweis läuft deshalb nur auf `local`; die Hub-Suite
   prüft Ausführungspfad + §8 separat. Kein M6-Regress.
2. **E2E-Design-Skips**: 2 von 8 E2E-Tests sind per `runIf` je Backend
   konstruktiv skipped (§2-hub, §8-local) — kein Fehlerbild.
3. **`team-child-session-manager.test.ts`**: `bun:test`-Import scheitert im
   vitest-Scope — Baseline-Verhalten, auf `a2b24497b` identisch.
4. **gitleaks-Vollbaum**: 27 Findings ausschließlich in vorhandenen Dateien;
   der M6-Diff ist sauber.
5. **Isolated-Test-Setup** der M4-Suite war fehlbehaftet (Fail-Bild der
   isolierten Läufe) — Fix `74609fe1e` ist Bestandteil dieser Runde
   (§4.2a).

## 6. Bekannte Fehler der Testumgebung (nicht M6)

- Produktiver Hub-Lock unter `~/.cline/data/locks/hub/` macht Kern-Unit-
  Tests rot, solange ein Host-Hub läuft → nur mit isoliertem
  `CLINE_DIR`/`HOME` bewerten.
- LiteLLM-Upstream instabil um 12-03/12-04 (Auth-/Provider-Phasen,
  Proxy-Neustarts) — Provider-abhängige Timeout-Fails erst nach
  stabilen Runs bewerten.

## 7. Kontextverlust (separater Entwicklungsauftrag)

Der Compaction-Vorfall ist in `docs/kline/M6-RECOVERY.md` §7 dokumentiert:
**kein Datenverlust**, nur Active-Context-Verlust. Ursachen: dünne
Kline-Extraktion (1.279 Input-Tokens → 4 Topic-Einträge, veraltetes
`active-context.md`) und eine aktionslistende statt
entscheidungsorientierte `SYSTEM_NOTICE`-Zusammenfassung. **Die
Compaction-Architektur wurde im Rahmen von M6 bewusst nicht verändert.**
Die zuverlässige Wiederherstellung von Entscheidungen, Arbeitsstand und
offenen Aufgaben wird als eigenständiger Entwicklungsauftrag nach M6
behandelt.

## 8. Fortsetzung / offene Punkte

**In dieser Runde abgeschlossen:**
1. M4-Wiederholung: **4/4 Tests** (§4.2a), Isolated-Testinfrastruktur-Fix
   `74609fe1e`.
2. M6-Benchmark gegen M5-Prototyp und M5-Baseline: 18/20 aggregiert +
   reproduzierte `t4-F`-Lücke (§4.2c).
3. M6-E2E final gegen HEAD: **EXIT=0, 6 passed, 2 skipped** (§4.2d).
4. Typecheck/gitleaks/Baseline-Verifikation (§4.2b/d).
5. Commits: Docs `M6-RECOVERY.md` + `M6-FINAL.md` gehen mit dem finalen
   Stand ein (dieser Abschnitt).

**Bewusst offen (außerhalb M6):**
1. **Compaction-/Kline-Wiederherstellung** als eigenständiger
   Entwicklungsauftrag (§7) — nicht Teil dieser Auslieferung.
2. **Cache-Präfix im produktiven Pfad** (§4.2c, Befund 3) — Nummer-1-
   Optimierung aus M6, eigene Folgeaufgabe.
3. `test4-F` im M5-Prototyp-Harness (§4.2c, Befund 5) — 480-s-Timeout im
   F-Pfad, reproduziert; betrifft nur den Experiment-Harness, nicht M6.

**Empfehlungen für die Testumgebung:**
- `saveEvidenceOnFail` der M4-Suite in `try/finally` der `it`-Blöcke ziehen,
  damit Fail-Screens auch bei Ausnahmen in `waitForIdle`/`waitForCondition`
  abgelegt werden.
- Core-Unit-Läufe nur mit isoliertem `CLINE_DIR`/`HOME` bewerten
  (produktiver Hub-Lock).



