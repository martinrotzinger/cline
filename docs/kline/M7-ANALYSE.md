# M7 — Reliable Context Budgeting & Compaction Recovery

**Ursachenanalyse und Implementierungsplan.** Stand 2026-12-07.
Worktree `/home/rom/workspaces/private/cad-m7-context-budget`,
Branch `feat/m7-context-budgeting`, Basis M6-HEAD `6798a2ede`.

---

## 1. Der Vorfall (Fakten, belegt)

| Fakt | Quelle |
|---|---|
| `litellm.ContextWindowExceededError: … maximum context length is 262144 tokens … prompt contains at least 262145 input tokens` | `~/.cline/data/sessions/1796133819462_0m7fg/…messages.json`, Index **2028** |
| Turn starb, Session-Status `failed`; nächste Nachricht erst nach manuellem Eingriff | Index 2029 („go on", 12-04 09:43) |
| **Keine** automatische Compaction davor | `kline/metrics.jsonl`: alle Einträge `mode:"manual"` (09:15, 09:42, 09:46, 15:54) |
| Compaction faltete 1.283 Nachrichten, Extraktion nutzte aber nur **1.279 Input-Tokens** | `metrics.jsonl` 12-04 09:42; analog 1.016 / 1.019 / 1.439 Tokens bei 2.034–2.465 gefalteten Nachrichten |
| Modell `mimo` über LiteLLM: `max_input_tokens: 180000`, `max_tokens: null`, `max_output_tokens: null` | live `GET localhost:4000/v1/model/info` (M7, 12-07) |
| Andere Modelle (`deepseek`, `general`, `qwen38`, `gpt-oss-120b`, `factory-*`): **alle drei Felder `null`** | dito |

Der Provider meldete **262.144** Tokens als Grenze, obwohl LiteLLM für `mimo`
`max_input_tokens: 180000` führt: die 262.144 stammen vom Upstream
(`openai/mimo`). **Beide Zahlen liegen weit unter dem tatsächlich angewachsenen
Kontext** (1,53 Mio. Tokens laut Metrik) — Kline hat die Grenze zu keinem
Zeitpunkt angewandt.

---

## 2. Ursache A — Auto-Compaction ist bei unbekanntem Limit abgeschaltet

`sdk/packages/core/src/extensions/context/compaction.ts:345-357`:

```ts
const modelMaxInputTokens = resolveEffectiveMaxInputTokens({
    maxInputTokens: context.model.info?.maxInputTokens,
    contextWindow:   context.model.info?.contextWindow,
});
// An unknown model limit is not evidence that the request is full. …
if (effectiveMode === "auto" && modelMaxInputTokens === undefined) {
    return undefined;                     // ← Auto-Compaction findet NIE statt
}
const rawMaxInputTokens = modelMaxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS;
```

Solange `model.info` kein Limit trägt, gibt es **keinen** Trigger. Der Zweig
`?? DEFAULT_MAX_INPUT_TOKENS` (128k) wird im `auto`-Modus nie erreicht — nur in
`manual` und `overflow_recovery`.

**Warum war `model.info` leer?** `context.model.info` kommt aus
`tryGetModelInfo(config) = resolveKnownModelsFromConfig(config)?.[config.modelId]`
(`session-runtime-orchestrator.ts:1736`). `knownModels` stammt aus
`providerConfig.knownModels` → sonst `config.knownModels` → sonst der statischen
`MODEL_COLLECTIONS_BY_PROVIDER_ID[providerId].models`
(`handler-factory.ts:103-131`). Für `openai-compatible` — den CLI-Pfad zu
LiteLLM — ist das **undefined**: keine statische Sammlung, und
`toProviderConfig` füllt `knownModels` nur aus `providerDefaults?.knownModels`
oder `generatedKnownModels` (`provider-settings.ts:241-246`).

**Der LiteLLM-Metadatenleser existiert, greift aber nicht:**

- `fetchLiteLlmPrivateModels()` liest `GET {base}/v1/model/info` und mappt
  `max_input_tokens → maxInputTokens`, `max_output_tokens/max_tokens → maxTokens`
  (`provider-defaults.ts:583-654`).
- Er ist **nur** unter `PRIVATE_PROVIDER_MODEL_FETCHERS.litellm` registriert
  (`:661-669`); `shouldLoadPrivateModels` und `isPrivateModelCatalogProvider`
  prüfen ausschließlich diese Registry (`:774-789`, `:678`).
- Ein Provider mit `providerId: "openai-compatible"` und `baseUrl:
  http://localhost:4000` durchläuft diesen Pfad **nicht**. Die LiteLLM-Limits aus
  `model_info` erreichen Kline also nie über den CLI-Provider.

**Zusatzlücke:** `maxInputTokens: info?.max_input_tokens ?? info?.max_tokens` —

---

## 3. Ursache B — Overflow-Recovery klassifiziert LiteLLM-Fehler nicht

Der Recovery-Pfad ist implementiert (`agent-runtime.ts:1387-1422`,
`overflowRecoveryAttempted` = genau ein Versuch; `compaction.ts:522-586` nutzt
dann deterministisch `basic`) — **greift aber nur bei
`lastErrorClass === "context_window_exceeded"`**.

`lastErrorClass` wird in `agent-runtime.ts:2025-2026` gesetzt aus
`event.errorClass ?? classifyProviderError(event.error)`.
`classifyProviderError` (`llms/src/providers/error-classification.ts:11-36`)
matcht `CONTEXT_WINDOW_PATTERNS` gegen den Text und verlangt zusätzlich einen
Status aus `CONTEXT_WINDOW_STATUSES = {400, 413, 422}` **oder** einen Code aus
`CONTEXT_WINDOW_CODES = {"context_length_exceeded"}`.

Die LiteLLM-Meldung lautet
`litellm.ContextWindowExceededError: litellm.BadRequestError:
ContextWindowExceededError: OpenAIException - This model's maximum context
length is 262144 tokens. However, you requested 0 output tokens and your prompt
contains at least 262145 input tokens, …`.

- `/maximum\s*context/i` **matcht** den Text,
- aber LiteLLM liefert den Status als verschachtelten **Text**
  (`litellm.BadRequestError`), nicht zwingend als HTTP-Status am SDK-Fehlerobjekt,
  und der Code ist der Klassenname `ContextWindowExceededError` statt
  `context_length_exceeded`. Der Code-Pfad greift also nicht; es bleibt der
  Status-Weg — und der ist **nicht verifiziert**. Im Vorfall hat er
  offensichtlich **nicht** gegriffen: der Turn endete ohne
  `context overflow recovery`-Notice.

**Verschärfend:** Der Fehlertext wurde als **Assistant-Nachricht** in die
Historie geschrieben (Index 2028). Er lag damit *im* Kontext und ist selbst ein
weiterer Overflow-Kandidat jedes Folgeversuchs.

**Konsequenz:** Es fehlt eine verifizierte, provider-unabhängige Erkennung
(LiteLLM-Klassennamen, Muster ohne Statuspflicht) **und** eine zweite
Sicherungsebene auf **Messwerten** statt Fehlertexten (§6.4).

---

## 4. Ursache C — die Budgetierung kennt keine Reserve

**C1 — Keine Sicherheitsreserve.** `COMPACTION_TRIGGER_RATIO = 0.9` ist die
einzige Größe (`compaction-shared.ts:19`); ein konfigurierbares
Reserve-Polster (Tokenizer-Drift, Provider-Overhead,
`max_output_tokens`-Zusage) existiert nicht. 10 % eines 262k-Fensters sind 26k —
aber bei `max_output_tokens: null` kann das Modell beliebig viel Ausgabe
anfordern. Die Reserve muss **neben** dem Ratio stehen, nicht darin.

**C2 — `modelMaxTokens` wird nur als Schalter genutzt.**
`resolveAutoRequestTargetTokens` (`compaction.ts:231-249`) verwendet
`context.model.info?.maxTokens` nur zur Auswahl des Zielverhältnisses, nicht als
Abzug. Fehlt der Wert, werden 50 % des Fensters als Ziel genommen, obwohl die
Ausgabe unbekannt ist — der „voraussichtliche nächste Modellrequest"
(Auftrag §3) ist damit nicht abgebildet.

**C3 — Der nächste Request ist nicht vorhersagbar.** Vor dem Trigger bekannt
sind nur `systemPrompt`, `tools` und die bisherige Historie; der **neue** Turn
(User-Input, Tool-Ergebnis) kommt erst nach der Entscheidung dazu. Ein Trigger
bei 90 % ohne δ-Polster riskiert genau den Fehler, den er verhindern soll.

**C4 — Schätzungen unterliegen im Vorfall.**
`estimateRequestInputTokens` rechnet mit `CHARS_PER_TOKEN = 3`
(`shared/src/llms/tokens.ts:8`). Korrigiert wird nur über
`MAX_INPUT_UNDERESTIMATE_FACTOR = 4` (`compaction.ts:376-383`) **und nur wenn**
`previousRequestInputTokens` vorliegt — genau der Pfad, der ohne je erfolgreichen
Request mit Limit gefehlt hätte.

---

## 5. Ursache D — Kline-Extraktion erhält ~1.000 statt eines vollen Fensters

`kline-compaction.ts:241-259`:

```ts
const summarizerInputLimit =
    resolveProviderMaxInputTokens(summarizerProviderConfig) ?? MIN_KLINE_INPUT_TOKENS;
const promptOverheadTokens = estimateTokens(
    KLINE_SYSTEM_PROMPT.length + topicIndex.length + recentEntries.length,
);
const availableInputTokens = Math.max(
    MIN_KLINE_INPUT_TOKENS, summarizerInputLimit - promptOverheadTokens,
);
```

Bei `mimo` liefert `resolveProviderMaxInputTokens` — je nachdem, ob `model.info`
das LiteLLM-Limit trägt — `undefined` (dann `MIN_KLINE_INPUT_TOKENS = 1.024`)
oder `180.000`. Die Metriken (`extractionInputTokens: 1.016 … 1.439`) beweisen:
im Vorfall lief der **1.024-Zweig**. Der Extraktions-LLM sah ein 1-KB-Fenster,
während 2.034–2.465 Nachrichten (1,1–1,4 Mio. Zeichen) archiviert wurden. Alles,
was nicht in diese 4–6 Nachrichten passte, wurde nie betrachtet — weder
Entscheidungen noch Testmatrix noch offene Punkte.

**Was der Store vor der Compaction besaß:** `kline/metrics.jsonl` (1 Eintrag je
Compaction), `kline/original/*.jsonl` (vollständig), `kline/context/state.json`,
`kline/topics/*.md`. Der **Inhalt** der Entscheidungen lag nur im Modellkontext
(Recovery §7): der Store wurde erst *während* der Compaction geschrieben, nicht
laufend. Die Extraktion konnte deshalb nur liefern, was sie selbst neu
zusammenfasste — aus einem 1-KB-Fenster.

Ursache D erklärt die **dünne Extraktion** (Auftrag §4), nicht den Overflow
(§2). Beide hängen an derselben Wurzel: leeres `model.info`.

bei `null`-Feldern entstehen `undefined`-Werte, die
`buildModelFromPrivateSource` (korrekt) verwirft. Ein Modell mit nur
`max_input_tokens` erhält dann keinen Output-Wert; das ist richtig, muss aber
diagnostizierbar sein (§7).

**Antwort auf die Auftragsfrage:** Kline erhält die LiteLLM-Modellgrenzen im
CLI-`openai-compatible`-Pfad **nicht** und verwendet für die
Compaction-Entscheidung ausschließlich `model.info`. Bei fehlendem Limit wird
nicht „unbegrenzt" angenommen, sondern **gar nicht** compacted (silent no-op) —
derselbe Effekt, nur ohne Warnung.


---

## 6. Zielarchitektur der Korrektur

**Eine** Budget-Auflösung, **eine** Quelle, überall dieselbe Zahl — für
Compaction, Kline-Extraktion, CLI-Anzeige und Statusleiste.

### 6.1 `resolveContextBudget()` — die einzige Wahrheit

Neues Modul `sdk/packages/core/src/extensions/context/context-budget.ts`:

```ts
type BudgetSource =
  | "user-explicit"          // ProviderSettings.contextWindow / maxInputTokens / modelInfo
  | "provider-runtime"       // Live-Metadaten des Endpoints (LiteLLM /v1/model/info)
  | "model-metadata"         // Katalog / knownModels
  | "provider-default"       // Manifest-Default des Providers
  | "conservative-fallback"; // kein Limit bekannt → sicherer Wert + Warnung

interface ContextBudget {
  maxInputTokens: number;        // Prompt-Budget, nie unbegrenzt
  source: BudgetSource;
  contextWindow?: number;        // rohes Fenster, nur Diagnose
  reservedOutputTokens: number;  // explizit oder abgeleitet, nie 0
  safetyReserveTokens: number;   // konfigurierbar
  effectiveTriggerTokens: number;// maxInput − reserve − expectedNextTurn
  details: BudgetDiagnostics;    // §7
}
```

**Prioritätsregel (verbindlich):**

1. **`user-explicit`** gewinnt immer — explizite Nutzerlimits.
2. **`provider-runtime`** (LiteLLM `max_input_tokens`) schlägt
   `model-metadata`, weil sie den angeschlossenen Endpoint beschreibt.
   *Kleinere Grenze gewinnt:* die 262.144 des Upstreams überschreiben die 180.000
   von LiteLLM **nicht**.
3. **`model-metadata`** (Katalog) füllt Lücken.
4. **`provider-default`** nur, wenn sonst nichts existiert.
5. **`conservative-fallback`** ersetzt „unbegrenzt": fester, dokumentierter Wert
   (`DEFAULT_MAX_INPUT_TOKENS`) **plus Warnung**. Unbekannt ist nie unbegrenzt
   und nie still.

**Widersprüche:** aus mehreren *verlässlichen* Quellen wird das **Minimum**
gebildet; ab > 20 % Abweichung entsteht ein `BudgetConflict` in der Diagnose.

**Reserve (C1/C2/C3):**
`reservedOutputTokens = maxOutputTokens ?? max(maxInput · 0.1, 4k)`;
`safetyReserveTokens` Default 8k bzw. 5 %;
`expectedNextTurnTokens` aus dem Mittel der letzten Turns, mindestens
`MIN_NEXT_TURN_RESERVE`; daraus
`effectiveTriggerTokens = maxInput − reservedOutput − safetyReserve − expectedNextTurn`.

**Graceful degradation:** bei `conservative-fallback` wird bei 70 % statt 90 %
compacted und die Unsicherheit in der CLI angezeigt (§7).

### 6.2 LiteLLM-Metadaten an den richtigen Pfad binden

`fetchLiteLlmPrivateModels` wird auch für Endpoints genutzt, die kein
`litellm`-Provider sind — erkannt über die **Registry** (Capability
`privateModelCatalog` + Endpoint-Probe), nicht über `providerId === "..."` im
Compaction-Code. `model_info`-Felder werden **einzeln** übernommen
(`max_input_tokens` ODER `max_output_tokens` ODER `max_tokens`); `null` zählt als
„nicht geliefert", nicht als 0. Ergebnis: `ProviderSettings.knownModels` →
`providerConfig.knownModels` → `model.info` → `resolveContextBudget()`.

### 6.3 Automatische Compaction

- Trigger ausschließlich aus `resolveContextBudget()`.
- **Immer aktiv**, auch bei `conservative-fallback`.
- **Keine Wiederholungsschleife:** Mindestabstand von einem Turn
  (`lastCompactionAt`) und Unterdrückung, solange die geschätzte Nutzung nach der
  Compaction unter dem Trigger liegt.
- **Tool-Interaktionen unversehrt:** Schnitt weiterhin nur an Paar-Grenzen; ein
  Test sichert, dass ein `tool_use` ohne `tool_result` nie abgetrennt wird.
- **CLI-Anzeige** liest dieselbe Funktion → kein Auseinanderdriften.



### 6.4 Overflow-Recovery kontrolliert

- Erkennung erweitert um LiteLLM-Klassennamen (`ContextWindowExceededError`) und
  Muster ohne Statuspflicht, **plus** `MeasurementOverflow`
  (letzter Request-Input ≥ bekanntes Limit) — Recovery hängt damit nicht am
  Fehlertext-Probing.
- Ein Recovery-Versuch pro Run bleibt (`overflowRecoveryAttempted`).
- **Kein erneutes Ausführen nicht-idempotenter Aktionen:** abgeschlossene
  Tool-Paare bleiben erhalten; der Retry sendet dieselbe Historie mit
  kompaktierter Mitte. Ein Test sichert, dass ein `write_file`-Ergebnis weder
  verschwindet noch dessen `tool_use` erneut läuft.

### 6.5 Arbeitsstand-Wiederherstellung — „Summarize, don't truncate"

- Extraktionsfenster = **volles** Summarizer-Budget aus
  `resolveContextBudget()`; bei Überschreitung Map-Reduce über Zeitsegmente,
  sodass bei 2.000+ Nachrichten **jedes** Segment gesehen wird (nicht nur die
  letzten 1.024 Tokens).
- **Kline-Store laufend füttern** statt erst bei Compaction: Entscheidungen,
  Testresultate, offene Punkte, erledigte Aufgaben werden inkrementell
  persistiert; die Compaction konsolidiert Vorhandenes, statt es zu erraten.
- Erhaltungspflichten als Testmatrix: Binding Decisions,
  Implementierungsstand, erledigte/offene Aufgaben, Testergebnisse,
  `kline://`-Referenzen.

### 6.6 Fork (M6) nach Compaction

`context-fork.ts` projiziert bereits den Sidecar. Neue Tests: Fork **vor**,
**nach** und **nach mehreren** Compactions; fortgesetzte Worker behalten ihren
Kontext, neue Worker erben den kompaktierten Parent; Snapshot-Isolation und
Resume.

---

## 7. Observability

CLI-Diagnose (`/context`) rendert **nur gemessene** Werte:

| Feld | Quelle |
|---|---|
| Limit + `source` | `resolveContextBudget()` |
| Belegung | `lastRequestInputTokens` (Provider-Usage); Schätzung nur **als Schätzung markiert** |
| Reserve | `reservedOutputTokens + safetyReserveTokens` |
| Auslösegrund | Modus (`auto`/`manual`/`overflow_recovery`) + errechnete Trigger-Tokens |
| Nach Compaction erhalten | Store-Diff (Decisions/Topics/offene Punkte) |
| Unsicherheit | `conservative-fallback` und `BudgetConflict` |

Schätzungen werden nie als gemessene Tokens ausgegeben; beide Werte erscheinen
getrennt und benannt.

---

## 8. Umsetzungsplan (logisch getrennte Commits)

| # | Commit | Inhalt |
|---|---|---|
| 1 | `feat(core): context budget resolution` | Budgetmodul + Prioritätsregel + Diagnose + Unit-Tests (§6.1) |
| 2 | `fix(core): apply resolved budget to auto compaction` | Trigger/Reserve/Fallback statt silent no-op (§6.3) |
| 3 | `fix(llms): LiteLLM model_info for compatible endpoints` | Metadatenbindung, `null`-Felder (§6.2) |
| 4 | `fix(core): classify LiteLLM overflow and measure recovery` | Erkennung, ein Versuch, keine Doppel-Ausführung (§6.4) |
| 5 | `feat(core): kline extraction budget and rolling store` | Volles Fenster, Map-Reduce, inkrementelle Persistenz (§6.5) |
| 6 | `feat(cli): context budget diagnostics` | `/context`-Ausgabe (§7) |
| 7 | `test(cli): M7 acceptance` | Tests aus Auftrag §6 + Fork-Matrix (§6.6) |
| 8 | `docs(kline): M7 report` | Ergebnisse, Regressionen, E2E |

**Tests mit künstlich kleinen Fenstern** (Auftrag §6): 1k/2k/4k über einen
Fake-Provider — kein Hunderttausende-Token-Verbrauch nötig.

### Stand nach Commit 1 und 2

`d93f5f629` — `resolveContextBudget()` in
`sdk/packages/core/src/extensions/context/context-budget.ts`, exportiert über
`@cline/core`. Regeln, die beim Implementieren festgelegt wurden:

- **Ein Limit wird nie geraten.** Unbekannte Limits ergeben ein konservatives
  Budget *plus* Warnung und werden als `conservative` markiert; die Herkunft
  jedes Werts steht in `source`.
- **Eine Quelle, die nur ein Fenster meldet, ist nicht der Prompt-Budget.**
  Sie wird mit `BUDGET_CONTEXT_WINDOW_INPUT_RATIO` (0.9) abgeleitet, weil das
  Fenster den Output des Modells enthält. Meldet eine Quelle beides, gilt
  `min(maxInputTokens, contextWindow)` — genau wie das alte
  `resolveEffectiveMaxInputTokens`, damit Compaction und Gateway nicht
  auseinanderlaufen.
- **Spätere Quellen können das Budget nur senken.** Live-Metadaten der
  LiteLLM-Instanz (`mimo`: 180000) gewinnen gegen eine optimistische
  Upstream-Angabe (262144), weil der Proxy das Limit durchsetzt.
- **Reserven sind opt-in** (`enforceReserves`). Bekannte Limits behalten die
  etablierte 0.9-Policy bitgleich; die Reserven (Output, Sicherheitsmarge,
  kommender Turn) werden immer berechnet und ausgewiesen, verschieben den
  Trigger aber nur, wenn der Aufrufer sie erzwingen muss.

`1d821e1c7` — Compaction nutzt ausschließlich noch `resolveContextBudget()`:

| Vorher | Nachher |
|---|---|
| eigener Resolver, konnte vom Gateway abweichen | derselbe Resolver wie das Gateway |
| unbekanntes Limit ⇒ Auto-Compaction aus | unbekanntes Limit ⇒ konservatives Budget, früherer Trigger |
| Overflow-Recovery konnte „nicht voll" schließen | Overflow-Recovery kompaktiert immer |

Diagnose enthält jetzt `budgetSource`, `budgetConservative`, die drei Reserven
und `budgetWarnings` — eine interne Annahme wird nie als Messung geloggt.

Die 24 vor meiner Änderung fehlschlagenden Tests in `src/hub`,
`src/services/local-runtime-bootstrap*`, `src/extensions/plugin`,
`src/session/team` und `src/settings` schlagen unverändert fehl (Hub-Ports,
ETXTBSY, 20s-Timeouts in dieser Umgebung) — keine davon in `extensions/context`
oder `runtime/orchestration`. Dort laufen 380 Tests grün.


---

## 9. Offene Punkte / Risiken

1. Ob der LiteLLM-SDK-Fehler einen `status` trägt, ist **nicht** verifiziert —
   Ursache B bleibt bis zum Test hypothesenbelegt; §6.4 adressiert das
   unabhängig davon über Messwerte.
2. „Endpoint ist LiteLLM" ohne Provider-ID-Vergleich ist eine
   Verhaltensänderung; Lösung über Capability + Probe, nicht über String-Match.
3. Die Kline-Store-Erweiterung muss rückwärtskompatibel bleiben (bestehende
   `kline/context/`-Dateien weiter lesbar).
