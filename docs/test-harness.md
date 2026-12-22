# Test harness

Operator runbook for the shipped suite under `tests/`. Independent
adversarial probes live in `verify/` and are **not** this page
(`docs/verify.md`). CI identity / secret gates are `docs/ci.md`.

## Intent

Prove the contracts a compiler cannot see: the unpacked `dist/`
matches the manifest, privacy stay fail-closed, Dexie upgrades keep
rows, the MCP binary answers over stdio, and the native-bridge wire
stays minimized. Real Chrome is a separate opt-in (B\*) because a
skipped B-layer used to let a dead extension ship with a green suite.

A green `bun run test` without `EXOCORTEX_BROWSER_TESTS=1` is L1–L5
plus unit tests. It is not evidence the extension loads in Chrome.

## Architecture

```
bunfig.toml  preload tests/preload.ts   fake-indexeddb (test-only)
package.json pretest                    bun run build → dist/
        │
        ├ L1  tests/manifest-artifact-contract.test.ts
        ├ L2  tests/privacy-guard.test.ts
        ├ L3  tests/db-migration.test.ts
        ├ L4  tests/mcp-tool-surface.test.ts     (spawns bun src/mcp/cli.ts)
        ├ L5  socket / relay / client           (no Chrome)
        ├ B*  smoke-* / live-* / overlay        (opt-in Puppeteer)
        └ E   tests/webgpu-embedder.test.ts     (3 tests download MiniLM)
```

| Layer | File | What it gates |
|---|---|---|
| Preload | `tests/preload.ts` + `bunfig.toml` | Installs `fake-indexeddb/auto` **before** Dexie evaluates. `tests/environment-guard.test.ts` fails by name if you ran `bun test` from the wrong directory so the preload never loaded. |
| L1 | `tests/manifest-artifact-contract.test.ts` | `dist/` exists and is newer than `src/`; every manifest path was emitted; `dist/content.js` parses as a **classic** script (no top-level `import`/`export`); no `fake-indexeddb` in the bundle; every `chrome.*` API called in `src/` has a declared permission (including `nativeMessaging` for `connectNative` / `sendNativeMessage`); extension-pages CSP includes `wasm-unsafe-eval`; `dist/manifest.json` equals `public/manifest.json` and there is no root `manifest.json`. |
| L2 | `tests/privacy-guard.test.ts` | Hostname-substring blocklist, privileged schemes, URL/DOM sanitization. Do not narrow it to pass a fixture (`docs/privacy-guard.md`). |
| L3 | `tests/db-migration.test.ts` | Open a genuine v5-shaped DB, then the shipped schema. In-process cases assert v5 → v6 row survival and `frame_visuals`. A subprocess (`tests/fixtures/open-real-db-over-v5.ts`) opens the real `ExocortexDatabase` singleton (`src/lib/db.ts` is `version(7)`) and asserts `verno === 7` plus the v7 `embeddings.source` stamp (`undefined` → `"fallback"`, rows kept). |
| L4 | `tests/mcp-tool-surface.test.ts` | Spawns `bun src/mcp/cli.ts` and speaks JSON-RPC. Tool set is a **set**, not a count (`EXPECTED_TOOLS`). Spawn env is `EXOCORTEX_NATIVE_BRIDGE=0` and `EXOCORTEX_DESKTOP_POLLING=0` so the binary is the empty in-process harness. |
| L5 | `tests/native-bridge-socket.test.ts`, `tests/native-host-relay.test.ts`, `tests/native-bridge-client.test.ts` | Real Unix socket, Chrome native-messaging framing against the relay, service-worker client reconnect/redaction. No Puppeteer. Protocol v4. |
| B\* | files below | Real headless Chrome against freshly built `dist/`. Skip unless `EXOCORTEX_BROWSER_TESTS=1`. |
| Embedder | `tests/webgpu-embedder.test.ts` | Three tests download `Xenova/all-MiniLM-L6-v2`. Skip unless `EXOCORTEX_EMBEDDER_TESTS=1`. Ladder/demotion tests in the same file always run. |

B\* files (`test.skipIf(!BROWSER_TESTS_ENABLED)` or `!enabled`):

| File | Role |
|---|---|
| `tests/smoke-unpacked.test.ts` | Extension service worker starts |
| `tests/smoke-capture-recall.test.ts` | Consented dwell lands in Dexie |
| `tests/smoke-privacy-guard.test.ts` | Blocked hosts are not captured |
| `tests/smoke-sidepanel-semantic-search.test.ts` | Panel hybrid search + privacy shield |
| `tests/smoke-sidepanel-mobile-slice.test.ts` | Mobile-slice preview |
| `tests/live-browser-bridge.test.ts` | No native host: worker healthy, bridge degraded |
| `tests/live-native-bridge.test.ts` | Host registered in a throwaway `--user-data-dir` (never `~/.config/google-chrome`) |
| `tests/focus-shield-overlay.test.ts` | Overlay show/dismiss |

Launch policy is `tests/fixtures/browser-launch.ts`: always
`headless: true`, `--host-resolver-rules=MAP * 127.0.0.1`. Capture
suites must call `seedCaptureConsent()` (`docs/capture-consent.md`).

## Defaults

| Knob | Default | Notes |
|---|---|---|
| `bun run test` | `pretest` + `bun test tests/` | Rebuilds `dist/` first |
| `bun test` | no `pretest` | Fresh checkout fails L1 until `bun run build` |
| `EXOCORTEX_BROWSER_TESTS` | unset → skip | `"1"` runs B\*. Always headless. |
| `EXOCORTEX_EMBEDDER_TESTS` | unset → skip 3 tests | Does not skip the rest of `webgpu-embedder.test.ts` |
| Bun hook timeout | 5s | Too short for Chrome launch/close |
| `BROWSER_SETUP_TIMEOUT_MS` | 60s | Poll budget for service-worker start (`tests/fixtures/wait-for.ts`) |
| `BROWSER_SETUP_HOOK_TIMEOUT_MS` | 75s | Hook budget: poll + `puppeteer.launch()` |
| `CAPTURE_TIMEOUT_MS` | 25s | Dwell 5s plus write path on a loaded machine |

`package.json` `"test"` is `bun test tests/`. `verify/` is outside
that glob.

## Usage

```bash
bun run test                                          # L1–L5; B* skipped
EXOCORTEX_BROWSER_TESTS=1 xvfb-run -a bun run test    # CI form, real Chrome
EXOCORTEX_EMBEDDER_TESTS=1 bun run test               # also download MiniLM
```

Run from the **repository root**. Bun resolves `bunfig.toml` (and
therefore the preload) against the current working directory.

New B\* file: import `BROWSER_TESTS_ENABLED` and
`extensionLaunchOptions` from `tests/fixtures/browser-launch.ts`,
poll with `waitForCondition`, and pass an explicit timeout to
**both** `beforeAll` and `afterAll`. Prefer
`BROWSER_SETUP_HOOK_TIMEOUT_MS` on `beforeAll` when the hook itself
polls for `BROWSER_SETUP_TIMEOUT_MS`.

B\* capture tests must `seedCaptureConsent(browser)` after launch.
Without it the tracker never arms a timer.

## Constraints

- Do not weaken L1 assertions to make a new test pass.
- Do not relax L2 to admit a fixture host.
- Do not weaken bridge redaction assertions. Live
  `exocortex_search_memory` over the wire is `{parsedAt, score, handle}`
  only (`docs/native-bridge.md`).
- `fake-indexeddb` is test-only. L1 fails if it appears in `dist/`.
  The MCP CLI imports it on purpose (`src/mcp/cli.ts`) for the
  in-process harness; that is not the Chrome bundle.
- B\* never treats a live desktop `DISPLAY` as a test display.
  CI still wraps in `xvfb-run -a` so a display exists; windows do
  not appear on the operator desktop.
- `tests/live-native-bridge.test.ts` writes the host manifest inside
  the throwaway profile. It does not install a user-level host.
- L4's spawned CLI opts the bridge **out**. A green L4 is not a live
  bridge. B5 (`live-native-bridge.test.ts`) is the Chrome-connected
  path.
- CI (`.github/workflows/ci.yml`) sets both browser and embedder
  env vars. Venue details: `docs/ci.md`.

## Pitfalls

- **`bun test` is not `bun run test`.** Direct `bun test` skips
  `pretest`. L1 "dist/ exists" / "dist/ is fresh" then fail on a
  fresh or stale checkout. That is the contract working.
- **A skipped B-layer is not a pass.** `test.skipIf` is silent
  success in the summary. `EXOCORTEX_BROWSER_TESTS=1 xvfb-run -a bun run test`
  is the form that actually loads `dist/` in Chrome.
- **Bun's 5s hook default kills Chrome teardown.** Task #2830 gave
  `afterAll(..., BROWSER_SETUP_TIMEOUT_MS)` to the five `smoke-*.test.ts`
  files and `tests/live-browser-bridge.test.ts`. Copy that. As of
  that change, `tests/focus-shield-overlay.test.ts` and
  `tests/live-native-bridge.test.ts` still close Chrome in an untimed
  `afterAll` (Bun default 5s). A slow `browser.close()` there fails
  the hook after the assertions already passed.
- **Hook timeout must exceed the poll budget.**
  `BROWSER_SETUP_HOOK_TIMEOUT_MS` is 75s because `puppeteer.launch()`
  runs *before* `waitForCondition`'s 60s clock. A `beforeAll` timed
  at 60s that also polls for 60s can die with Bun's generic hook
  error instead of `waitForCondition`'s "timed out waiting for …".
  Several smoke files still use the 60s hook timeout; do not copy
  that when the hook launches Chrome *and* polls.
- **Wrong cwd → `MissingAPIError`.** `bun test` from a parent
  directory never loads `tests/preload.ts`. Dexie then has no
  IndexedDB. `tests/environment-guard.test.ts` names that mistake;
  do not debug it as a schema failure.
- **Consent is fail-closed in B\* too.** Capture tests that forget
  `seedCaptureConsent()` wait out `CAPTURE_TIMEOUT_MS` and fail.
  Unit tests that call `executeDwellCapture()` directly bypass the
  gate on purpose (`docs/capture-consent.md`).
- **`verify/` is not L1–L5.** `bun run test` never picks it up.
  Do not fold probes into `package.json` `"test"` to make a probe
  failure look like a harness regression (`docs/verify.md`).
- **L3 in-process cases stop at v6.** The shipped database is
  version 7. The `verno === 7` and embedding-source stamp assertions
  run in the subprocess fixture so they do not pollute the
  process-global fake IndexedDB.
- **WebGPU is not proven here.** B\* Chromium has no
  `navigator.gpu`. Treat a green suite as Wasm/CPU plus ladder unit
  tests (`docs/on-device-embeddings.md`).
