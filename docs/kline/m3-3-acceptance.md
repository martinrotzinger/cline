# Kline M3.3 — Acceptance-Bericht (Restart-Persistenz delegierter Subagenten)

**Status: ABGESCHLOSSEN** — alle vier Acceptance-Szenarien grün.

- **Suite:** `apps/cli/src/kline-m33-acceptance.tuistory.e2e.test.ts`
- **Start:** `cd apps/cli && bunx vitest run --config vitest.m33-acceptance.config.ts`
- **Letzter vollständiger Lauf (run10, 2026-12-01):** 4/4 ✓ in 557 s, `SUITE_EXIT=0`
- Umgebung: isolierter Datenbaum `/tmp/kline-m33-acceptance` (CLINE_DIR/CLINE_DATA_DIR/…),
  Evidence unter `/tmp/m33-evidence/`, Live-Provider = LiteLLM-Proxy des Environments
  (Port 4000, seit 30.11. laufend — nicht Suite-getrieben; der Testhub-Port
  `39771` ist nach Abschluss frei, keine verwaisten CLI-Prozesse).

Jedes Szenario startet die **echte gebaute CLI** (`apps/cli/dist/index.js`) in einem
tuistory-PTY; Prozessneustarts sind echte Prozesse (neue PID, nur Disk-State).

## Ergebnis je Szenario

| # | Szenario | Ergebnis | Laufzeit |
|---|----------|----------|----------|
| A | Regulärer Restart (`--resume` + `/resume`) | **PASS** | 64.1 s |
| B | Cancellation + Restart | **PASS** | 336.0 s |
| C | Unerwarteter Prozessabbruch (SIGKILL) | **PASS** | 77.0 s |
| D | Fehlerhafte Persistenzdaten | **PASS** | 76.6 s |

### A — Regulärer Restart: PASS

- **Session-IDs:** Root `1796122584068_txfp7` (completed);
  Context-Kind `…__agent_fe04dfac-…` (completed);
  Worker-Kind `…__agent_d6024486-…` (completed, `contextPackageId=cp_mx4l16uj_94mr52`).
- **Prozessneustarts:** 3 echte CLI-Prozesse — (1) Initial mit `spawn_agent`
  (Context-Agent + Worker + Context-Package), (2) `--resume <rootId>`,
  (3) frischer Prozess + `/resume` im TUI.
- **Nachweis:** `a-restored-screen.txt` (Dialog-Liste nach Restart),
  `a-ctx-summary-0.txt` / `a-wrk-summary-0.txt`
  (`context · restored · done` bzw. `worker · restored · done`, `usage: …`),
  `a-restored-detail.txt`, `a-via-slash-resume.txt` (zweiter Resume-Weg).
- Beide Resume-Wege stellten **dieselben 2 Agenten** wieder her; dritte
  Wiederherstellung ohne Duplikate (Count-Assertion `/ 2 total`, nie `/ 4`).
- Root-Transkript enthält Marker `M33-ACCEPTANCE-MARKER-7391`, Worker-Transkript
  `CTX-A-OUTPUT-7391`, Rollen (`subagentRole`), Usage-Stats und die
  `contextPackageId`-Referenz überleben beide Restarts (DB-Verifikation).

### B — Cancellation + Restart: PASS

- **Session-IDs:** Root `1796122648095_2oi45` (**completed** — Eltern-Session
  nicht abgebrochen), Context `…__agent_cf1528ee-…` (completed),
  Worker `…__agent_6e683191-…` (**cancelled**, `contextPackageId=cp_mx4l3i6a_s539ve`).
- **Prozessneustarts:** 2 echte CLI-Prozesse — (1) Lauf-Session mit
  tickendem Worker, (2) `--resume <rootId>` nach Abbruch.
- **Nachweis:** `agents-b-select.txt` (Dialog mit laufendem Worker),
  `b-wrk-detail-0.txt` (`worker · running · 1 iterations` — Auswahl des
  laufenden Workers), `b-worker-tool-activity.txt` (persistierte
  Shell-Tätigkeit), `b-cancel-feedback.txt` (UI-Cancel),
  `b-restored.txt` / `agents-b-restored.txt` (abgebrochener Worker nach Restart
  auffindbar, Teildaten abrufbar).
- DB-Bestätigung: Worker-Zeile `cancelled`, Eltern-Root `completed`.

### C — Unerwarteter Prozessabbruch: PASS

- **Session-IDs:** Root `1796122984990_szbdi` (nur SIGKILL — DB `failed` +
  `terminal_marker=stale_session_reconciler`), Context `…__agent_a1c7fb33-…`
  (completed), Worker `…__agent_03449bb7-…` (DB `failed`, im Dialog als
  **`worker · restored · interrupted`** wiederhergestellt).
- **Prozessneustarts:** 2 echte CLI-Prozesse — (1) laufender Worker, exakt
  dieser Testprozess per `SIGKILL` beendet (eigene PID via PID-File), (2)
  `--resume <rootId>`.
- **Nachweis:** `c-worker-tool-activity.txt` (persistierte Aktivität vor dem
  Kill), `c-restored.txt` (`/ 2 total`), `c-wrk-summary-0.txt`
  (`worker · restored · interrupted`), `c-restored-detail.txt`
  (Worker-Transkript `WORKER-C-FULL-500` abrufbar), Kontext-Transkript
  vollständig (DB: `>1` Messages nach Restart).

### D — Fehlerhafte Persistenzdaten: PASS

- **Session-IDs:** D1 (intakt) Root `1796123062812_jh8vw` mit 2 Kindern
  (beide completed, Worker `contextPackageId=cp_mx4lbfps_poqg80`);
  D2 (isoliert, beschädigt) Root `1796123106210_y267g` (keine Subagenten).
- **Prozessneustarts:** 4 echte CLI-Prozesse — Green (D1, danach SIGKILL),
  Red (D2, Transcript gezielt mit `{{{ definitely-not-json #corrupt`
  beschädigt, danach SIGKILL), Recovery (`--resume` auf D2 — Prozess bleibt
  lebend, Fehler wird in ≤45 s sichtbar, keine still leere Session),
  D1-Resume (intakte Subagenten restaurieren).
- **Nachweis:** `d-recovery-screen.txt` (Fehlermeldung bei beschädigtem
  Datensatz), `agents-d-corrupt-session.txt` (`/ 0 total`, keine Leakage aus
  A oder D1), `d-intact-sibling-agents.txt`, `d-wrk-summary-0.txt`
  (`worker · restored · done`), `d-ctx-summary-0.txt`
  (`context · restored · done`), Transkript `CTX-D-OUTPUT-5550` abrufbar.


## Validierung

| Check | Ergebnis |
|-------|----------|
| Acceptance-Suite (4 Szenarien) | ✓ 4/4, `SUITE_EXIT=0` |
| `bun run typecheck` (apps/cli) | ✓ `TSC_EXIT=0` |
| Biome (geänderte Dateien) | ✓ sauber |
| Unit-Regression (`bun run test:unit`, apps/cli) | ✓ `UNIT_EXIT=0` |
| Verwaiste Prozesse nach Abschluss | 0 |
| Testport 39771 (Suite-Hub) | frei |

## Gefundene und behobene Fehler

1. **PTY-Child erbte Runtime-Personality-Env** (ursprünglicher Test-Hub):
   Hub-Daemon-/Connector-/Non-Interactive-Variablen ließen den PTY-Child nicht
   als interaktive CLI starten; zusätzlich wurde das ungültige Flag `-b`
   verwendet. Behoben: explizit isolierte, gesäuberte Umgebung
   (`buildCliEnv()`), Validierungsregel in `.clinerules/general.md`
   (inkl. Variablenliste).
2. **Früh-Tastatureingaben verschluckt:** Während des TUI-Boots werden
   Keystrokes geschluckt (erstes `/agents` kam nie an). Behoben:
   `typeConfirmed()` — Echo-Needle-Wartung mit Ctrl+U-Clear und 3 Retries.
3. **Dialog-Zeilformat:** Der `/agents`-Dialog rendert **keine Agent-IDs**,
   sondern Task-Snippets + Rollen-Summary (`context · restored · done`); die
   Zeilenzahl rendert mit Doppelbyte-Glyph — `includes("/ 2 total")` schlug
   fehl. Behoben: summary-/DB-basierte Assertions + `totalRegex()`.
4. **Ticker-Loop-Selbstabbruch:** Identische `echo B/C TICK`-Aufrufe lösen den
   Duplicate-Call-Guard der Runtime aus → Worker beendeten sich selbst vor dem
   geplanten Cancel/Kill. Behoben: eindeutige Befehle pro Tick
   (`$(date +%s%N)`) + explizites Verbot identischer Aufrufe im Prompt.
5. **Korrupte Session wurde als leere Session fortgesetzt:** Der
   Persistenz-Reader gibt bei unparsebarem JSON `[]` ohne Fehler zurück.
   Behoben (Produktfix, `session-runtime.ts`): `assertPersistedMessagesReadable()`
   erkennt die Korruption und wirft einen sichtbaren Fehler — Szenario D
   verifiziert diese Fehlermeldung.
6. **`waitForIdle`-Falsch-Negativ:** `Thinking... (esc to cancel)` verschwindet
   zwischen Streaming-Phasen, während der Turn weiterläuft. Behoben: Idle =
   keine Cancel-Hints **und** keine Spinner-Glyphen **und** stabiler Screen
   über zwei Proben.

