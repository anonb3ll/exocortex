# Context restore, checkpoints, and drift

Operator runbook for working-memory goals, cognitive checkpoints,
and the two drift paths. Overlay Restore is local
(`docs/focus-shield.md`). This is **not** the contract-v1
`KIND_FIELDS.checkpoint` reservation — that kind has no MCP
projector (`docs/projection.md`).

## Intent

Keep a goal stack and a restoration prompt on the user's machine,
then answer agents with a title-free view of the same rows. The
side panel shows captured text. Anything that leaves the process
substitutes the site (or a bare marker) recorded at capture
(`src/lib/title-provenance.ts`).

Four MCP tools, two of them live:

| Tool | Kind | Bridge |
|---|---|---|
| `exocortex_get_working_memory_stack` | last 10 stack rows, title-free | Live |
| `exocortex_restore_context` | latest (or looked-up) checkpoint prompt, title-free | Live |
| `exocortex_set_focus_anchor` | write `device://` frame + stack goal | Live |
| `exocortex_create_cognitive_checkpoint` | write checkpoint + stack | **Not** in `BRIDGE_BACKED_TOOLS` — CLI Dexie |
| `exocortex_detect_drift` | compare two CLI `cognitive_frames` | **Not** bridge-backed |

Calling `exocortex_create_cognitive_checkpoint` or
`exocortex_detect_drift` over a connected bridge still reads or
writes the empty in-process database.

## Architecture

```
dwell (consent + 5s)  →  service worker
        │ first non-Distraction frame → activeAnchorFrame
        │   pushWorkingMemoryStack("Focus: <entity>")
        │ Deep Work → Distraction → captureCheckpoint(anchor)
        │   openTabsContext = the *current* (distraction) tab
        ▼
Chrome Dexie
  working_memory_stack     last 5 in the side panel
  cognitive_checkpoints    Focus Shield Restore (full text)
        │
        ├ GET_FOCUS_SHIELD_CONTEXT
        │     getContextRestorationKit(undefined, { wireSafe: false })
        ├ native bridge  get_working_memory_stack   site label
        └ native bridge  restore_context            site label
```

| Piece | Path | Role |
|---|---|---|
| Provenance | `src/lib/title-provenance.ts` | Site vs category label; `device://` is not captured |
| Anchors | `src/lib/agents/context-anchor-agent.ts` | `captureCheckpoint`, stack, `wireSafeCheckpoint` |
| Prompt | `src/lib/models/cognitive-state-engine.ts` `buildContextRestorationSummary` | Full tabs vs site-only tabs |
| MCP handlers | `src/mcp/tools.ts` | Restore always `wireSafe: true`; create uses a dummy `device://` frame |
| Bridge | `src/bridge/protocol.ts` | `minimizeWorkingMemoryStack`; `minimizeRestorationPrompt` also `redactUrls` |
| Overlay Restore | `src/background/service-worker.ts` `GET_FOCUS_SHIELD_CONTEXT` | Local, full-fidelity. Does **not** call `handleRestoreContext` |
| Drift (live) | same dwell path `evaluateContextDrift(anchor, frame, recentSwitches)` | Nudge + overlay. Real 5-minute hop count |
| Drift (MCP) | `handleDetectDrift` | CLI frames; hop argument is `frames.length` (≤ 10) |

`KIND_FIELDS.checkpoint` is a schema reservation. Do not call
`projectCheckpoint`. Live restore is this page's MCP tool.

## What Chrome actually writes

On each consented dwell the service worker:

1. Sets `activeAnchorFrame` on the **first** non-`Distraction /
   Rabbit Hole` frame, persists it in `chrome.storage.session`
   (falls back to `local`), and pushes `Focus: <entity>` onto the
   stack. Restored frames older than the retention cutoff are
   dropped so a long Chrome sleep cannot keep driving drift.
2. When the stored anchor is still `Deep Work (Drafting/Coding)`
   and the **new** frame is `Distraction / Rabbit Hole`, writes a
   checkpoint of the **anchor** (not the rabbit-hole page).
   `openTabsContext` is the tab that triggered the transition —
   often the distraction page.
3. Otherwise, if an anchor already exists, runs in-extension
   drift (`recentSwitches` from the observer) and may paint a
   nudge. That is not `exocortex_detect_drift`.

No other dwell path writes `cognitive_checkpoints`.
`exocortex_set_focus_anchor` (live) writes a `device://mcp/…`
frame and a stack row. It does **not** write a checkpoint, so
`restore_context` will not see it.

## Wire vs panel

At rest the full goal, entity, summary, tab titles, and URLs stay
in Dexie. The side panel reads them. Overlay Restore uses
`wireSafe: false`, so the prompt prints `• <title> (<url>)`.

Wire-facing reads (MCP, native bridge) rebuild the prompt from
`wireSafeCheckpoint`:

- `fromCapturedPage !== false` (missing flag counts as captured)
- derived entity → `safeFocusLabel` or `(captured page)`
- derived goal → `safeGoalTitle` or that same label
- summary on a captured row → the label (classifier copy of the
  title or excerpt must not ride along)
- tabs → printable public host, else `(captured page)`

`device://` MCP checkpoints (`fromCapturedPage === false`) pass
through unchanged, then the bridge still runs `redactUrls` on the
prompt string.

A row written before the provenance flags (task #2632) is treated
as captured. A missing flag must never read as "safe". Chrome's
built-in classifier paraphrases titles, which is why this is a
stored flag and not a string comparison after the frame is gone.

## Defaults

| Input | Default | Notes |
|---|---|---|
| Stack (MCP) | last **10** | `handleGetWorkingMemoryStack(10)` |
| Stack (panel) | last **5** | `db.working_memory_stack` by `lastUpdatedUtc` |
| Restore lookup | latest checkpoint | `focusEntity` is optional |
| `focusEntity` | max 200 chars | Bridge `requireOnlyKeys`; extra keys rejected |
| Goal / entity (set) | max 200 chars | `workingStateSummary` max 2000 |
| Auto-checkpoint | Deep Work → Distraction only | Other category changes do not snapshot |
| MCP create schema | `goalTitle`, `primaryFocusEntity`, `stateSummary` | Handler also accepts `openTabsContext`; the published schema does not list it |

Restore lookup when `focusEntity` is set:

1. Exact `primaryFocusEntity` **only** on rows with
   `focusDerivedFromPageTitle === false` (agent-written). Matching
   a captured title would be a "does this title exist" oracle.
2. Else scan the latest 50 rows for `safeFocusLabel === focusEntity`
   (the label the wire already exposed).
3. Else the latest checkpoint, same as an empty call.
4. No row → `{ restorationPrompt: null }`.

## Usage

Live stack and restore (bridge on, extension connected, after a
Deep Work → Distraction dwell or an in-Chrome checkpoint):

```js
exocortex_get_working_memory_stack()
// → [{ stackId, activeGoal: "Deep Work: example.com",
//      status, lastUpdatedUtc, contextCheckpointId }]

exocortex_restore_context()
// → { restorationPrompt: "### Mental State Resumption …" }

exocortex_restore_context({ focusEntity: "example.com" })
```

Live agent goal (writes Chrome stack, **not** a checkpoint):

```js
exocortex_set_focus_anchor({
  goalTitle: "Ship the restore runbook",
  primaryFocusEntity: "exocortex"
})
```

Ephemeral checkpoint (CLI Dexie — seed and restore in the **same**
process with `EXOCORTEX_NATIVE_BRIDGE=0`, or expect `null` / empty
stack over a connected bridge):

```js
EXOCORTEX_NATIVE_BRIDGE=0
exocortex_create_cognitive_checkpoint({
  goalTitle: "Ship the restore runbook",
  primaryFocusEntity: "exocortex",
  stateSummary: "Docs pass for checkpoints vs stack"
})
exocortex_restore_context({ focusEntity: "exocortex" })
```

`exocortex_detect_drift` is the same ephemeral store. Seed
`exocortex_record_frame` twice in-process, or do not treat
`isContextDrift: false` as "the browser is on task".

## Tests

- `tests/bridge-title-redaction.test.ts` — captured title stays at
  rest; stack / restore / query_frames never return it; agent
  `device://` goals pass through; gist path is not an entity
- `tests/title-surface-lows.test.ts` — stdio restore ignores a
  caller `wireSafe: false`; intranet hosts print the marker
- `tests/focus-shield-context.test.ts` — panel asks
  `GET_FOCUS_SHIELD_CONTEXT`, not the MCP handler
- `tests/bridge-protocol.test.ts` — `restore_context` /
  `get_working_memory_stack` / `set_focus_anchor` in protocol v4

## Pitfalls

- **`create_cognitive_checkpoint` is ephemeral.** A connected
  native bridge does not file it in Chrome. Use Overlay Restore
  after a Deep Work → Distraction dwell, or seed the CLI Dexie
  in-process. `set_focus_anchor` *is* live but only updates the
  stack — `restore_context` reads checkpoints.
- **Two restore callers.** Overlay Restore is
  `GET_FOCUS_SHIELD_CONTEXT` → `wireSafe: false` (titles and URLs
  in the side panel). MCP `exocortex_restore_context` is always
  `wireSafe: true`. Passing `{ wireSafe: false }` as a tool
  argument is ignored (`handleRestoreContext` has no such option).
- **Auto-checkpoint tabs are the trigger tab.**
  `openTabsContext` is the distraction page that ended Deep Work,
  not the editor tabs. Wire-safe prompts print that host (or the
  marker), never the first-tab title.
- **Stack Resume is inert.** The panel button sets `data-goal`;
  the click handler only honors `data-url` reopen
  (`docs/sidepanel.md`).
- **`exocortex_detect_drift` is not the overlay.** It is
  ephemeral, reads CLI `cognitive_frames`, and passes
  `frames.length` (capped at 10) as the 5-minute hop count. The
  dwell path uses the observer's real hop list. The MCP result
  also drops `vectorSignalAvailable`, so "no drift" cannot be
  told from "no usable embeddings". Desktop `desktop://` /
  `sourceType: "desktop_window"` frames short-circuit to None.
- **Empty vectors used to score as identical.**
  `hasComparableVectors` rejects `[]` before `cosineDistance`.
  Fallback hash vectors are not a meaning signal
  (`docs/on-device-embeddings.md`).
- **Popup "Where was I?" is not this path.** The popup calls
  `recallLatestContext()` on `dwell_blocks`, not
  `cognitive_checkpoints`
  (`docs/portfolio-demo-task-337.md`).
- **Reserved kind is not a tool.** Do not advertise a
  `checkpoint` projector.
