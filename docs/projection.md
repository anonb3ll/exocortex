# Projection (contract v1)

Operator runbook for the Exocortex → unified-agent projection
contract. The projector lives in this repository because
minimisation has to happen at the source: it is the only module
that sees a full URL or a clean-text excerpt, and nothing it
emits may contain either.

This is **not** capture consent (`docs/capture-consent.md`).
`consentBasis` is provenance metadata on the wire record. It
does not open the Chrome dwell gate.

## Intent

Emit an allowlisted, size-bounded record a receiver can
independently re-validate. Exocortex does not persist the edge;
the hub consumer is `browser_derive_task_reference`, which must
still check that the task exists and is non-terminal.

Two MCP tools:

| Tool | Kind | Bridge |
|---|---|---|
| `exocortex_project_focus_anchor` | `focus_anchor` | **Not** in `BRIDGE_BACKED_TOOLS` — always the CLI Dexie |
| `exocortex_project_task_reference` | `task_reference` | Live (protocol v4). Builds the focus-anchor inside the service worker, then wraps the edge |

Calling `exocortex_project_focus_anchor` over a connected bridge
still reads the empty in-process database.

## Architecture

```
latest cognitive_frames row  (Chrome Dexie when bridged for
                             project_task_reference; else CLI Dexie)
        │ handleGetFocusAnchor({ wireSafe: true })
        │   captured http(s) frames → site / "<category> on <site>"
        │   device:// MCP frames    → entity the agent supplied
        ▼
projectFocusAnchor            src/lib/projection/contract-v1.ts
        │ redact URL-shaped text → [redacted-link]
        │ clamp focus_entity 200, state_digest 280
        │ origin_ref = first 8 bytes SHA-256(url) as 16 hex
        │ drop extra source keys (pageTitle, excerpt, …)
        ▼
focus_anchor record  (≤ 8 KiB)
        │
        └─ project_task_reference → task_reference edge
             task_ref ua://task/<id>
             relation always suggested_by_focus
```

| Piece | Path | Role |
|---|---|---|
| Projector | `src/lib/projection/contract-v1.ts` | `projectFocusAnchor`, `projectTaskReference`, `KIND_FIELDS`, size / vocab checks |
| MCP handlers | `src/mcp/tools.ts` | Pull latest frame, force `wireSafe`, hardcode `originSurface: "browser"` |
| Bridge | `src/bridge/protocol.ts` | `project_task_reference` validator; `minimizeBridgeResult` passes the record through (the projector already stripped the source) |
| Mobile glance | `src/lib/mobile-slice.ts` `projectMobileFocusGlance` | Same projector, local to the side panel. Empty source → placeholders, does not throw |
| Receiver (out of tree) | unified-agent `browser_derive_task_reference` | Re-validates; this repo never writes the edge |

`KIND_FIELDS` also names `cognitive_frame`, `checkpoint`,
`telemetry`, and `vault_proposal`. Those are **schema
reservations**: no MCP projector, no bridge type. Do not call
them APIs. Live load/fatigue tools are
`exocortex_get_cognitive_load_telemetry` /
`exocortex_get_sanitized_telemetry_export` (`docs/telemetry.md`),
not a `telemetry` projection kind.

Desktop poller / `exocortex_record_desktop_frame` write
`db.frames` only. Projection reads `cognitive_frames`. Those
rows cannot be projected (`docs/desktop-ingest.md`).

## Defaults

| Input | Default | Notes |
|---|---|---|
| `originMachine` | `"desktop"` | Max 64 characters; **rejected**, not trimmed |
| `originSurface` | `"browser"` | Hardcoded in the handler. Not a tool argument |
| `trustTier` | `"local"` | `local` / `remote` / `vault` |
| `consentBasis` | `"standing_local_capture"` | Not `exocortexCaptureConsent` |
| `taskId` | required | Integer 1…999_999_999 |
| `confidence` | required | `[0, 1]`; rounded to 4 decimal places |
| Record size | ≤ 8 KiB | `MAX_RECORD_BYTES` |
| `CONTRACT_VERSION` | `"1.0"` | |

Free text is redacted and clamped. Structural problems and
out-of-vocabulary `intentCategory` / `cognitiveLoadLevel` throw
— a degraded record would hide a capture bug.

Missing entity, category, load level, or timestamp throws
`"no focus anchor captured yet — nothing to project"`.

## What a record contains

`focus_anchor` payload (exactly these keys):

- `focus_entity` — clamped, links redacted
- `intent_category` — closed vocabulary
- `cognitive_load_level` — `Low` / `Medium` / `High` / `Overload`
- `state_digest` — clamped summary, links redacted
- `origin_ref` — 16 hex chars. Empty URL still hashes. Stable
  across `projected_at`; changes when the URL changes

`task_reference` payload:

- `task_ref` — `ua://task/<id>`
- `relation` — always `suggested_by_focus`
- `confidence` — caller-supplied, 4 d.p.
- `focus_entity` — copied from the projected anchor

Interop golden (pinned in
`tests/projection-contract-v1.test.ts` and the hub validator):

```
record_id: fa_me0mrk00_9e5c6cec61d711c5
origin_ref: 9e5c6cec61d711c5
url hashed: https://example.com/issues/279
captured_at: 1754524800000
```

A captured browser frame whose classifier entity is a page title
does **not** emit that title. `wireSafeUserState` runs first, so
the golden's `"S2 projection contract"` entity becomes
`example.com` on the live tool path
(`tests/projection-focus-anchor-tool.test.ts`). Direct
`projectFocusAnchor()` trusts its caller; the MCP / bridge path
does not.

## Usage

Live task edge (bridge on, extension connected):

```js
exocortex_project_task_reference({
  taskId: 279,
  confidence: 0.85
})
// → { contract_version: "1.0", kind: "task_reference",
//     payload: { task_ref: "ua://task/279",
//                relation: "suggested_by_focus", … } }
```

Focus-anchor only (ephemeral CLI Dexie — seed
`exocortex_set_focus_anchor` or `exocortex_record_frame` in the
**same** process, or expect the empty-store throw):

```js
EXOCORTEX_NATIVE_BRIDGE=0
exocortex_project_focus_anchor({ originMachine: "laptop" })
```

Overrides `originMachine`, `trustTier`, and `consentBasis` are
honoured on both tools. Extra keys are rejected on the bridge
(`requireOnlyKeys`).

## Tests

- `tests/projection-contract-v1.test.ts` — golden, privacy
  (no URL / title / excerpt / extra keys), size, vocab
- `tests/projection-focus-anchor-tool.test.ts` — live handler:
  captured title → site; `device://` entity passes through
- `tests/projection-task-reference.test.ts` — edge shape,
  confidence rounding, invalid id / confidence
- `tests/bridge-protocol.test.ts` — `project_task_reference` in
  protocol v4; lists agree with `BRIDGE_BACKED_TOOLS`

## Pitfalls

- **`project_focus_anchor` is ephemeral.** A connected native
  bridge does not feed it Chrome `cognitive_frames`. Use
  `exocortex_project_task_reference` for the live path, or seed
  the CLI Dexie in-process.
- **Captured titles do not cross.** On a browser frame, anything
  that is not already the site or the category is treated as
  page text. `device://` MCP anchors are the exception
  (`docs/native-bridge.md`).
- **Desktop ingest cannot be projected.** Poller rows never
  become `cognitive_frames`.
- **Empty URL is still an `origin_ref`.** `originRef("")` is a
  real 16-hex digest, not a sentinel. The mobile empty glance
  uses `0000000000000000` — that path does not call the
  projector.
- **`origin_machine` over 64 characters fails closed.** Focus
  entity and state digest are clamped with an ellipsis instead.
- **`consentBasis` is not consent.** The Chrome toggle is
  `exocortexCaptureConsent`. Projection metadata does not arm
  a dwell timer.
- **Reserved kinds are not tools.** Do not advertise
  `cognitive_frame` / `checkpoint` / `telemetry` /
  `vault_proposal` projectors.
- **The receiver is the trust boundary.** This projector is a
  good citizen. The hub re-checks every rule and fails closed.
