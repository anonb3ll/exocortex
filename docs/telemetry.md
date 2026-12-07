# Telemetry

Operator runbook for cognitive-load clocks and the two MCP export
tools. Fatigue that drives Focus Shield is computed here
(`docs/focus-shield.md`). This is **not** the contract-v1
`KIND_FIELDS.telemetry` reservation — that kind has no MCP projector
(`docs/projection.md`).

## Intent

Expose session-level load, fatigue, and tab-hop cost without handing
an agent page text. Two tools, both in `BRIDGE_BACKED_TOOLS`:

| Tool | Shape | Bridge |
|---|---|---|
| `exocortex_get_cognitive_load_telemetry` | `ObserverStateSnapshot`: clocks + `currentMetrics` + **`activeFrame`** | Live. Minimizer keeps the frame, strips URL / title / excerpt, runs `wireSafeUserState` |
| `exocortex_get_sanitized_telemetry_export` | `HighLevelTelemetryExport`: metrics + category + clocks, `sanitized: true` | Live. `minimizeBridgeResult` passes the object through — it already has no frame |

Use the snapshot when a hub needs the latest classified frame
alongside the meters. Use the sanitized export when the receiver
must not see an `activeFrame` at all (Decision 2026-07-29 Option B).

`exocortex_detect_drift` is a different tool, **not** bridge-backed,
and reads CLI `cognitive_frames`. Do not treat a telemetry number as
a drift verdict.

## Architecture

```
dwell (consent + 5s)  →  service worker
        │ classify + createCognitiveFrame
        │ stateObserver.evaluateTelemetry(frame)
        │ persistObserverState()  →  chrome.storage
        ▼
FocusShieldManager.evaluateFrameSequence(metrics)   fatigue ≥ 80
GET_TELEMETRY  (side panel)                         snapshot + nudge
native bridge  get_cognitive_load_telemetry         minimized snapshot
native bridge  get_sanitized_telemetry_export       metrics only
```

| Piece | Path | Role |
|---|---|---|
| Formula | `src/lib/models/cognitive-state-engine.ts` `calculateContinuousLoadAndFatigue` | Load 0–1, fatigue 0–100, switch cost in seconds |
| Observer | `src/lib/agents/state-observer.ts` | Tab-switch timestamps, session start, 2h inactivity reset |
| Snapshot tool | `src/mcp/tools.ts` `handleGetCognitiveLoadTelemetry` | `stateObserver.getLatestObserverSnapshot()` |
| Sanitized tool | `handleGetSanitizedTelemetryExport` | `getSanitizedTelemetryExport(sourceDevice)` |
| Bridge | `src/bridge/protocol.ts` | Snapshot: `minimizeFrame` on `activeFrame`. Export: pass-through |
| Side panel | `GET_TELEMETRY` in `src/background/service-worker.ts` | Same observer; also returns `nudge` + `activeStack` (not on the MCP tools) |
| Nudge | `src/lib/agents/neuroergonomic-nudge-agent.ts` | Advisory copy at fatigue ≥ 75; banner CTA has no handler |

The observer that holds tab hops and session minutes is a **process
singleton**. In Chrome that is the service worker. The MCP CLI
imports its own copy with empty clocks. Unbridged calls therefore
report `recentTabSwitchesIn5Mins: 0` and session minutes since the
CLI started, even if the browser has been hopping tabs all morning.

## Formula

`calculateContinuousLoadAndFatigue` in
`src/lib/models/cognitive-state-engine.ts`:

| Output | How |
|---|---|
| `cognitiveLoadScore` (0–1, 2 dp) | Category base + `min(0.3, max(0, (tabHops − 3) × 0.05))` |
| `contextSwitchCost` (seconds) | `round(tabHops × 18)` |
| `fatigueIndex` (0–100) | `min(100, round(timeFatigue + velocityFatigue))` |

Category base load: Deep Work `0.85`, Research `0.65`, Task Execution
`0.6`, Communication `0.45`, Distraction `0.2`, Idle `0.1`.

Time fatigue: `min(60, (sessionMinutes / 60) × 40)` — 60 points after
90 minutes. Velocity fatigue: `min(40, tabHops × 4)`.

`activeDwellSeconds` is accepted by the function and **not used**.
Fatigue is session time plus recent tab hops, not how long the
current page has been open. A long quiet session stays below the
overlay; a short noisy one can cross it.

Tab hops are timestamps in the last **5 minutes**
(`stateObserver.cleanupTabSwitches`). Session start resets after
**2 hours** of inactivity (`SESSION_INACTIVITY_RESET_MS`).

No latest `cognitive_frames` row: snapshot still returns the clocks
with `cognitiveLoadScore: 0.1`, `fatigueIndex: 0`,
`contextSwitchCost: 0`. Sanitized export then labels
`intentCategory: "Idle / Transition"` and stamps `timestampUtc` as
now.

## Defaults

| Input | Default | Notes |
|---|---|---|
| `sourceDevice` (sanitized export) | `"local"` | Caller-supplied string. Not detected from the OS |
| Overlay threshold | `80` | `FocusShieldManager`; no UI (`docs/focus-shield.md`) |
| Nudge rest copy | `≥ 75` | Side-panel banner; Focus Shield can still be off |
| Inactivity reset | 2 hours | Observer clocks, not Dexie rows |

## Usage

Live snapshot (needs the native bridge and a connected extension):

```json
{ "name": "exocortex_get_cognitive_load_telemetry", "arguments": {} }
```

Over the wire `data.activeFrame` is a minimized frame (`frameId`,
`timestampUtc`, `sessionId`, `sourceType`, `userState` after
`wireSafeUserState`, `activeDwellSeconds`). URL, title, excerpt, and
`userActions` are gone. Captured titles in `userState` become the
site label (`docs/native-bridge.md`).

Metrics-only export:

```json
{
  "name": "exocortex_get_sanitized_telemetry_export",
  "arguments": { "sourceDevice": "laptop" }
}
```

Fields: `cognitiveLoadScore`, `fatigueIndex`, `contextSwitchCost`,
`intentCategory`, `recentTabSwitchesIn5Mins`,
`cumulativeSessionMinutes`, `timestampUtc`, `sourceDevice`,
`sanitized: true`. No `activeFrame`, URL, title, or excerpt.
`intentCategory` comes from the latest `cognitive_frames` row, not
from desktop-poller `db.frames`.

The side panel does not call these MCP tools. It sends
`GET_TELEMETRY` and paints meters plus `#nudge-banner`.

## Constraints

- Both tools are live only while the bridge is on (the default) and
  the extension is connected. Otherwise the envelope is `ephemeral`
  and the answer is the CLI observer.
- `KIND_FIELDS.telemetry` in the projection contract is unused. Do
  not call `projectTelemetry`.
- Desktop poller rows cannot feed these tools (`docs/desktop-ingest.md`).
- Tests in `tests/telemetry-export.test.ts` and
  `tests/telemetry-sync-privacy.test.ts` are Dexie/unit tests. They
  do not launch Chrome. A green run is not a B* pass.

## Pitfalls

- **Snapshot ≠ sanitized.** A bridged snapshot still contains
  `activeFrame`. That is intentional. Pick the export tool if the
  receiver must not see a frame object.
- **Two observers.** CLI `stateObserver` does not inherit Chrome tab
  hops or session minutes. `source: "ephemeral"` on either tool
  means the clocks are the MCP process, not the browser.
- **Dwell does not raise fatigue.** The parameter exists on the
  calculator and is ignored. Overlay math is session + hops.
- **Banner before overlay.** Nudge rest copy fires at 75; Focus
  Shield overlay at 80 and only when the toggle is on. Seeing a
  recommendation is not evidence the overlay ran.
- **`sourceDevice` is a label.** The export does not fingerprint a
  machine. Whatever the caller passed is what comes back.
- **`exocortex_detect_drift` is not this path.** It is ephemeral and
  reads CLI frames. Overlay / parking stay on the dwell → observer →
  Focus Shield path.
