import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import {
  embedWithFallback,
  isWebGpuAvailable,
  isBrowserLikeRuntime,
  fallbackLadder,
  runtimeLadder,
  applyDemotions,
  demoteBackend,
  isBackendDemoted,
  isEmbedderRealmPoisoned,
  probeWebGpuDevice,
  setPipelineLoaderForTests,
  resetEmbedderRuntimeState,
  MAX_INPUT_CHARS,
  EMBED_TIMEOUT_MS,
  type EmbeddingBackend,
} from "../src/lib/models/webgpu-embedder";
import {
  createOffscreenEmbedderClient,
  OFFSCREEN_DOCUMENT_PATH,
  OFFSCREEN_SKIP_WEBGPU_QUERY,
  SKIP_WEBGPU_SESSION_KEY,
} from "../src/background/offscreen-embedder-client";
import { FIXTURES, runReproducibleLeg, notReproducedLeg } from "../scripts/benchmark-webgpu-embeddings";

// These three tests download Xenova/all-MiniLM-L6-v2. That fetch is not part
// of the extension under test, and the suite must stay green when
// huggingface.co is unreachable. Opt in the same way as the browser layer.
// Assertions inside a test that runs are unchanged.
const EMBEDDER_TESTS_ENABLED = Boolean(process.env.EXOCORTEX_EMBEDDER_TESTS);

// This suite runs under Bun (no window/importScripts, no navigator), so
// @huggingface/transformers loads its Node bundle, which only accepts
// cpu/cuda devices. fallbackLadder() reflects that: it resolves to ["cpu"]
// here, not ["wasm"] or ["webgpu"] — those are browser-only execution
// providers and proving them needs a real browser (Puppeteer B*-layer, same
// pattern as the rest of this repo's browser-only evidence). That gap is
// labeled NOT-REPRODUCED below rather than skipped silently.

beforeEach(() => {
  resetEmbedderRuntimeState();
});

describe("webgpu-embedder: environment detection", () => {
  test("reports no WebGPU and no browser-like runtime under Bun", () => {
    expect(isWebGpuAvailable()).toBe(false);
    expect(isBrowserLikeRuntime()).toBe(false);
  });

  test("fallback ladder is cpu-only in this Node/Bun runtime", () => {
    expect(runtimeLadder()).toEqual(["cpu"]);
    expect(fallbackLadder()).toEqual(["cpu"]);
  });
});

describe("webgpu-embedder: backend demotion", () => {
  test("applyDemotions drops a demoted higher rung and keeps the floor", () => {
    demoteBackend("webgpu");
    expect(isBackendDemoted("webgpu")).toBe(true);
    expect(applyDemotions(["webgpu", "wasm"])).toEqual(["wasm"]);
  });

  test("applyDemotions keeps the original ladder when demoting would empty it", () => {
    demoteBackend("cpu");
    expect(applyDemotions(["cpu"])).toEqual(["cpu"]);
  });

  test("resetEmbedderRuntimeState clears demotions", () => {
    demoteBackend("webgpu");
    resetEmbedderRuntimeState();
    expect(isBackendDemoted("webgpu")).toBe(false);
    expect(applyDemotions(["webgpu", "wasm"])).toEqual(["webgpu", "wasm"]);
  });
});

describe("webgpu-embedder: fallback behavior", () => {
  test.skipIf(!EMBEDDER_TESTS_ENABLED)("lands on cpu and returns a valid 384-dim normalized vector", async () => {
    const result = await embedWithFallback("a short piece of synthetic fixture text");
    expect(result.backend).toBe("cpu");
    expect(result.dimension).toBe(384);
    expect(result.vector).toHaveLength(384);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);

    const norm = Math.sqrt(result.vector.reduce((sum, v) => sum + v * v, 0));
    expect(norm).toBeGreaterThan(0.9);
    expect(norm).toBeLessThan(1.1);
  }, 30000);

  test("rejects empty input instead of silently embedding nothing", async () => {
    await expect(embedWithFallback("   ")).rejects.toThrow(/non-empty/);
  });

  test.skipIf(!EMBEDDER_TESTS_ENABLED)("bounds oversized input rather than sending it whole to the model", async () => {
    const huge = "x ".repeat(MAX_INPUT_CHARS); // well over MAX_INPUT_CHARS once trimmed
    const result = await embedWithFallback(huge);
    expect(result.dimension).toBe(384);
  }, 30000);
});

describe("webgpu-embedder: resource limits", () => {
  test("timeout and input-length limits are finite and positive", () => {
    expect(EMBED_TIMEOUT_MS).toBeGreaterThan(0);
    expect(MAX_INPUT_CHARS).toBeGreaterThan(0);
  });
});

describe("benchmark harness", () => {
  test.skipIf(!EMBEDDER_TESTS_ENABLED)("cpu leg reproduces on a fixed fixture set with timing stats", async () => {
    const leg = await runReproducibleLeg();
    expect(leg.backend).toBe("cpu");
    expect(leg.reproduced).toBe(true);
    expect(leg.runs).toBe(FIXTURES.length);
    expect(leg.durationsMs).toHaveLength(FIXTURES.length);
    expect(leg.meanMs).toBeGreaterThanOrEqual(0);
    expect(leg.p50Ms).toBeGreaterThanOrEqual(0);
    expect(leg.p95Ms).toBeGreaterThanOrEqual(leg.p50Ms as number);
  }, 60000);

  test("webgpu and wasm legs are explicitly labeled NOT-REPRODUCED in this environment, not silently skipped", () => {
    for (const backend of ["webgpu", "wasm"] as const) {
      const leg = notReproducedLeg(backend);
      expect(leg.backend).toBe(backend);
      expect(leg.reproduced).toBe(false);
      expect(leg.runs).toBe(0);
      expect(leg.reason).toBeTruthy();
    }
  });

  test("fixture set is fixed, non-empty, and free of obvious PII markers", () => {
    expect(FIXTURES.length).toBeGreaterThan(0);
    for (const text of FIXTURES) {
      expect(text).not.toMatch(/@|\bssn\b|\bpassword\b/i);
    }
  });
});

function makeFake384Vector(seed = 0.25): Float32Array {
  const vec = new Float32Array(384);
  vec[0] = seed;
  vec[1] = Math.sqrt(Math.max(0, 1 - seed * seed));
  return vec;
}

/**
 * Temporarily simulates a browser-like offscreen realm (`window` + `navigator.gpu`)
 * and restores the original globals in `finally`.
 */
async function withSimulatedBrowserGpu<T>(
  gpu: unknown,
  fn: () => Promise<T>
): Promise<T> {
  const hadWindow = "window" in globalThis;
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  Object.defineProperty(globalThis, "window", {
    value: {},
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: { gpu },
    configurable: true,
    writable: true,
  });

  try {
    return await fn();
  } finally {
    if (origWindow) {
      Object.defineProperty(globalThis, "window", origWindow);
    } else if (!hadWindow) {
      delete (globalThis as Record<string, unknown>).window;
    }
    if (origNavigator) {
      Object.defineProperty(globalThis, "navigator", origNavigator);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  }
}

describe("webgpu-embedder: pre-flight device probe & webInitChain poisoning protection", () => {
  afterEach(() => {
    resetEmbedderRuntimeState();
  });

  test("falls back to WASM cleanly without entering Transformers.js WebGPU when requestDevice() rejects", async () => {
    const requestedBackends: EmbeddingBackend[] = [];
    setPipelineLoaderForTests(async (backend) => {
      requestedBackends.push(backend);
      return async () => ({ data: makeFake384Vector() });
    });

    await withSimulatedBrowserGpu(
      {
        requestAdapter: async () => ({
          requestDevice: async () => {
            throw new Error("GPU adapter blocklisted");
          },
        }),
      },
      async () => {
        expect(await probeWebGpuDevice()).toBe(false);
        const result = await embedWithFallback("synthetic test text");
        expect(result.backend).toBe("wasm");
        expect(result.dimension).toBe(384);
      }
    );

    // Pre-flight blocked WebGPU BEFORE calling the pipeline loader (so webInitChain stays untouched).
    expect(requestedBackends).toEqual(["wasm"]);
    expect(isBackendDemoted("webgpu")).toBe(true);
    expect(isEmbedderRealmPoisoned()).toBe(false);
  });

  test("falls back to WASM cleanly without entering Transformers.js WebGPU when requestDevice() returns null", async () => {
    const requestedBackends: EmbeddingBackend[] = [];
    setPipelineLoaderForTests(async (backend) => {
      requestedBackends.push(backend);
      return async () => ({ data: makeFake384Vector() });
    });

    await withSimulatedBrowserGpu(
      {
        requestAdapter: async () => ({
          requestDevice: async () => null,
        }),
      },
      async () => {
        const result = await embedWithFallback("synthetic test text");
        expect(result.backend).toBe("wasm");
        expect(result.dimension).toBe(384);
      }
    );

    expect(requestedBackends).toEqual(["wasm"]);
    expect(isEmbedderRealmPoisoned()).toBe(false);
  });

  test("probeWebGpuDevice destroys the temporary probe device after probing", async () => {
    let destroyed = 0;
    await withSimulatedBrowserGpu(
      {
        requestAdapter: async () => ({
          requestDevice: async () => ({
            destroy: () => {
              destroyed += 1;
            },
          }),
        }),
      },
      async () => {
        expect(await probeWebGpuDevice()).toBe(true);
      }
    );
    expect(destroyed).toBe(1);
  });

  test("detects simulated webInitChain poisoning and recovers onto WASM via a single bounded offscreen reset", async () => {
    // Mirrors @huggingface/transformers' `webInitChain = webInitChain.then(load)`
    // (no rejection handler): once WebGPU rejects inside the chain, subsequent WASM
    // loads in the same JS realm immediately re-reject with the poisoned error.
    let currentRealmWebInitChain: Promise<unknown> = Promise.resolve();
    const loaderCallsByRealm: Array<{ realm: number; backend: EmbeddingBackend }> = [];
    let realmId = 0;

    function installSimulatedTransformersRealm() {
      realmId += 1;
      const myRealm = realmId;
      currentRealmWebInitChain = Promise.resolve();
      resetEmbedderRuntimeState();

      setPipelineLoaderForTests(async (backend) => {
        loaderCallsByRealm.push({ realm: myRealm, backend });
        const load = async () => {
          if (backend === "webgpu") {
            throw new Error("WebGPU createInferenceSession failed inside webInitChain");
          }
          return async () => ({ data: makeFake384Vector(0.5) });
        };
        currentRealmWebInitChain = currentRealmWebInitChain.then(load);
        return (await currentRealmWebInitChain) as (
          text: string,
          opts: { pooling: string; normalize: boolean }
        ) => Promise<{ data: Float32Array }>;
      });
    }

    // Track simulated offscreen document lifecycle.
    let hasDoc = false;
    const createdUrls: string[] = [];
    let closedCount = 0;
    const sessionData: Record<string, unknown> = {};

    const client = createOffscreenEmbedderClient({
      getOffscreen: () => ({
        hasDocument: async () => hasDoc,
        createDocument: async ({ url }) => {
          hasDoc = true;
          createdUrls.push(url);
          installSimulatedTransformersRealm();
          if (url.includes(OFFSCREEN_SKIP_WEBGPU_QUERY)) {
            demoteBackend("webgpu");
          }
        },
        closeDocument: async () => {
          hasDoc = false;
          closedCount += 1;
        },
        Reason: { WORKERS: "WORKERS" },
      }),
      sessionStorage: {
        get: async (defaults) => ({ ...defaults, ...sessionData }),
        set: async (items) => {
          Object.assign(sessionData, items);
        },
      },
      sendGenerateEmbedding: async ({ text, skipWebGpu }) => {
        if (skipWebGpu) demoteBackend("webgpu");
        try {
          const embedded = await embedWithFallback(text);
          return { status: "success", vector: embedded.vector, source: "model" };
        } catch {
          return {
            status: "success",
            vector: new Array(384).fill(0),
            source: "fallback",
            needsRealmReset: isEmbedderRealmPoisoned(),
          };
        }
      },
    });

    await withSimulatedBrowserGpu(
      {
        requestAdapter: async () => ({
          requestDevice: async () => ({ destroy: () => {} }),
        }),
      },
      async () => {
        // First request: realm 1 tries WebGPU -> poisons webInitChain -> WASM fails in realm 1 ->
        // offscreen reports needsRealmReset: true -> client resets ONCE onto ?skipWebGpu=1 ->
        // realm 2 skips WebGPU and succeeds directly on WASM!
        const res = await client.requestVectorEmbedding("recover from poisoned webgpu");
        expect(res.source).toBe("model");
        expect(res.vector).toHaveLength(384);

        // Subsequent request stays on WASM in realm 2 without resetting again.
        const res2 = await client.requestVectorEmbedding("second embedding stays on wasm");
        expect(res2.source).toBe("model");
        expect(res2.vector).toHaveLength(384);
      }
    );

    expect(createdUrls).toEqual([
      OFFSCREEN_DOCUMENT_PATH,
      `${OFFSCREEN_DOCUMENT_PATH}${OFFSCREEN_SKIP_WEBGPU_QUERY}`,
    ]);
    expect(closedCount).toBe(1);
    expect(client.getRealmResetCount()).toBe(1);
    expect(client.isWebGpuSkipped()).toBe(true);
    expect(sessionData[SKIP_WEBGPU_SESSION_KEY]).toBe(true);

    // Realm 1 tried webgpu then wasm (poisoned); realm 2 ONLY loaded wasm.
    expect(loaderCallsByRealm).toEqual([
      { realm: 1, backend: "webgpu" },
      { realm: 1, backend: "wasm" },
      { realm: 2, backend: "wasm" },
    ]);
  });

  test("caps realm resets at 1 and does not persist skipWebGpu when post-reset retry still fails (transient offline)", async () => {
    let hasDoc = false;
    let createCalls = 0;
    let closeCalls = 0;
    let sendCalls = 0;
    const sessionData: Record<string, unknown> = {};

    const client = createOffscreenEmbedderClient({
      getOffscreen: () => ({
        hasDocument: async () => hasDoc,
        createDocument: async () => {
          hasDoc = true;
          createCalls += 1;
        },
        closeDocument: async () => {
          hasDoc = false;
          closeCalls += 1;
        },
        Reason: { WORKERS: "WORKERS" },
      }),
      sessionStorage: {
        get: async (defaults) => ({ ...defaults, ...sessionData }),
        set: async (items) => {
          Object.assign(sessionData, items);
        },
      },
      sendGenerateEmbedding: async () => {
        sendCalls += 1;
        // Always reports needsRealmReset: true even after reset
        return { status: "success", vector: new Array(384).fill(0), source: "fallback", needsRealmReset: true };
      },
    });

    const r1 = await client.requestVectorEmbedding("first");
    expect(r1.source).toBe("fallback");
    expect(client.getRealmResetCount()).toBe(1);
    expect(createCalls).toBe(2); // initial + 1 reset
    expect(closeCalls).toBe(1);
    expect(sendCalls).toBe(2); // initial + 1 retry
    // Post-reset WASM retry did not prove healthy -> do not persist skipWebGpu across worker restarts.
    expect(sessionData[SKIP_WEBGPU_SESSION_KEY]).toBeUndefined();

    // Second request must NOT reset again.
    const r2 = await client.requestVectorEmbedding("second");
    expect(r2.source).toBe("fallback");
    expect(client.getRealmResetCount()).toBe(1);
    expect(createCalls).toBe(2);
    expect(closeCalls).toBe(1);
    expect(sendCalls).toBe(3);
    expect(sessionData[SKIP_WEBGPU_SESSION_KEY]).toBeUndefined();
  });

  test("does not trigger a realm reset on non-poisoned failures (e.g. offline model fetch)", async () => {
    let hasDoc = false;
    let closeCalls = 0;

    const client = createOffscreenEmbedderClient({
      getOffscreen: () => ({
        hasDocument: async () => hasDoc,
        createDocument: async () => {
          hasDoc = true;
        },
        closeDocument: async () => {
          hasDoc = false;
          closeCalls += 1;
        },
        Reason: { WORKERS: "WORKERS" },
      }),
      sendGenerateEmbedding: async () => ({
        status: "success",
        vector: new Array(384).fill(0),
        source: "fallback",
        needsRealmReset: false,
      }),
    });

    const res = await client.requestVectorEmbedding("offline query");
    expect(res.source).toBe("fallback");
    expect(closeCalls).toBe(0);
    expect(client.getRealmResetCount()).toBe(0);
    expect(client.isWebGpuSkipped()).toBe(false);
  });

  test("hydrates skipWebGpu from session storage so a restarted worker opens directly on WASM", async () => {
    let hasDoc = false;
    const createdUrls: string[] = [];
    const seenSkipFlags: Array<boolean | undefined> = [];

    const client = createOffscreenEmbedderClient({
      getOffscreen: () => ({
        hasDocument: async () => hasDoc,
        createDocument: async ({ url }) => {
          hasDoc = true;
          createdUrls.push(url);
        },
        closeDocument: async () => {
          hasDoc = false;
        },
        Reason: { WORKERS: "WORKERS" },
      }),
      sessionStorage: {
        get: async () => ({ [SKIP_WEBGPU_SESSION_KEY]: true }),
        set: async () => {},
      },
      sendGenerateEmbedding: async ({ skipWebGpu }) => {
        seenSkipFlags.push(skipWebGpu);
        return { status: "success", vector: Array.from(makeFake384Vector()), source: "model" };
      },
    });

    const res = await client.requestVectorEmbedding("after worker restart");
    expect(res.source).toBe("model");
    expect(createdUrls).toEqual([`${OFFSCREEN_DOCUMENT_PATH}${OFFSCREEN_SKIP_WEBGPU_QUERY}`]);
    expect(seenSkipFlags).toEqual([true]);
    expect(client.getRealmResetCount()).toBe(0);
  });

  test("coalesces concurrent requests during a single-flight realm reset and recovers both", async () => {
    let hasDoc = false;
    let closeCalls = 0;
    let createCalls = 0;
    let pendingSecondResolve: ((res: null) => void) | null = null;
    let callIndex = 0;

    const client = createOffscreenEmbedderClient({
      getOffscreen: () => ({
        hasDocument: async () => hasDoc,
        createDocument: async () => {
          hasDoc = true;
          createCalls += 1;
        },
        closeDocument: async () => {
          hasDoc = false;
          closeCalls += 1;
          // Simulate Chrome cancelling the second in-flight message channel when the doc closes.
          pendingSecondResolve?.(null);
          pendingSecondResolve = null;
        },
        Reason: { WORKERS: "WORKERS" },
      }),
      sendGenerateEmbedding: async ({ text, skipWebGpu }) => {
        callIndex += 1;
        if (skipWebGpu) {
          return { status: "success", vector: Array.from(makeFake384Vector()), source: "model" };
        }
        if (text === "first") {
          // Wait a tick so "second" is also in flight when "first" triggers reset.
          await new Promise((r) => setTimeout(r, 5));
          return { status: "success", vector: new Array(384).fill(0), source: "fallback", needsRealmReset: true };
        }
        return await new Promise<null>((resolve) => {
          pendingSecondResolve = resolve;
        });
      },
    });

    const [r1, r2] = await Promise.all([
      client.requestVectorEmbedding("first"),
      client.requestVectorEmbedding("second"),
    ]);

    expect(r1.source).toBe("model");
    expect(r2.source).toBe("model");
    expect(closeCalls).toBe(1);
    expect(createCalls).toBe(2); // 1 initial (shared single-flight) + 1 reset
    expect(client.getRealmResetCount()).toBe(1);
    expect(callIndex).toBe(4); // 2 initial + 2 retries on fresh WASM doc
  });

  test("handles closeDocument() TOCTOU when the offscreen document closes before closeDocument runs", async () => {
    let hasDoc = false;
    const createdUrls: string[] = [];
    let closeAttempts = 0;

    const client = createOffscreenEmbedderClient({
      getOffscreen: () => ({
        hasDocument: async () => hasDoc,
        createDocument: async ({ url }) => {
          hasDoc = true;
          createdUrls.push(url);
        },
        closeDocument: async () => {
          closeAttempts += 1;
          // Simulate Chrome reclaiming the document between hasDocument() and closeDocument().
          hasDoc = false;
          throw new Error("No current offscreen document.");
        },
        Reason: { WORKERS: "WORKERS" },
      }),
      sendGenerateEmbedding: async ({ skipWebGpu }) => {
        if (skipWebGpu) {
          return { status: "success", vector: Array.from(makeFake384Vector()), source: "model" };
        }
        return { status: "success", vector: new Array(384).fill(0), source: "fallback", needsRealmReset: true };
      },
    });

    const res = await client.requestVectorEmbedding("toctou close recovery");
    expect(res.source).toBe("model");
    expect(closeAttempts).toBe(1);
    expect(createdUrls).toEqual([
      OFFSCREEN_DOCUMENT_PATH,
      `${OFFSCREEN_DOCUMENT_PATH}${OFFSCREEN_SKIP_WEBGPU_QUERY}`,
    ]);
    expect(client.getRealmResetCount()).toBe(1);
  });

  test("serializes concurrent setupOffscreenDocument() and resetOffscreenForWasm() without racing createDocument/closeDocument", async () => {
    let hasDoc = true;
    const events: string[] = [];
    let releaseSetupCreate: (() => void) | null = null;
    let createIndex = 0;

    const client = createOffscreenEmbedderClient({
      getOffscreen: () => ({
        hasDocument: async () => hasDoc,
        createDocument: async ({ url }) => {
          createIndex += 1;
          const idx = createIndex;
          events.push(`create-start-${idx}:${url}`);
          if (idx === 1) {
            await new Promise<void>((resolve) => {
              releaseSetupCreate = resolve;
            });
          }
          hasDoc = true;
          events.push(`create-end-${idx}:${url}`);
        },
        closeDocument: async () => {
          events.push("close");
          hasDoc = false;
        },
        Reason: { WORKERS: "WORKERS" },
      }),
      sendGenerateEmbedding: async ({ skipWebGpu }) => {
        if (skipWebGpu) {
          return { status: "success", vector: Array.from(makeFake384Vector()), source: "model" };
        }
        // While this request is waiting on the poisoned response, Chrome dropped the
        // document and another caller started setupOffscreenDocument() (create #1).
        hasDoc = false;
        const concurrentSetup = client.setupOffscreenDocument();
        await new Promise((r) => setTimeout(r, 5));
        // Release create #1 slightly after resetOffscreenForWasm() begins so reset must wait for it.
        setTimeout(() => releaseSetupCreate?.(), 10);
        // Let concurrentSetup finish alongside our recovery.
        void concurrentSetup;
        return { status: "success", vector: new Array(384).fill(0), source: "fallback", needsRealmReset: true };
      },
    });

    const res = await client.requestVectorEmbedding("race setup vs reset");
    expect(res.source).toBe("model");
    expect(events).toEqual([
      `create-start-1:${OFFSCREEN_DOCUMENT_PATH}`,
      `create-end-1:${OFFSCREEN_DOCUMENT_PATH}`,
      "close",
      `create-start-2:${OFFSCREEN_DOCUMENT_PATH}${OFFSCREEN_SKIP_WEBGPU_QUERY}`,
      `create-end-2:${OFFSCREEN_DOCUMENT_PATH}${OFFSCREEN_SKIP_WEBGPU_QUERY}`,
    ]);
  });

  test("retries both concurrent callers when both receive needsRealmReset: true", async () => {
    let hasDoc = false;
    let closeCalls = 0;
    let releaseSecond: (() => void) | null = null;

    const client = createOffscreenEmbedderClient({
      getOffscreen: () => ({
        hasDocument: async () => hasDoc,
        createDocument: async () => {
          hasDoc = true;
        },
        closeDocument: async () => {
          hasDoc = false;
          closeCalls += 1;
        },
        Reason: { WORKERS: "WORKERS" },
      }),
      sendGenerateEmbedding: async ({ text, skipWebGpu }) => {
        if (skipWebGpu) {
          return { status: "success", vector: Array.from(makeFake384Vector()), source: "model" };
        }
        if (text === "first") {
          // Wait for second request to enter sendGenerateEmbedding, then trigger reset first.
          await new Promise((r) => setTimeout(r, 5));
          setTimeout(() => releaseSecond?.(), 15);
          return { status: "success", vector: new Array(384).fill(0), source: "fallback", needsRealmReset: true };
        }
        // Second request receives needsRealmReset: true AFTER first has already completed reset.
        await new Promise<void>((resolve) => {
          releaseSecond = resolve;
        });
        return { status: "success", vector: new Array(384).fill(0), source: "fallback", needsRealmReset: true };
      },
    });

    const [r1, r2] = await Promise.all([
      client.requestVectorEmbedding("first"),
      client.requestVectorEmbedding("second"),
    ]);

    expect(r1.source).toBe("model");
    expect(r2.source).toBe("model");
    expect(closeCalls).toBe(1);
    expect(client.getRealmResetCount()).toBe(1);
  });
});
