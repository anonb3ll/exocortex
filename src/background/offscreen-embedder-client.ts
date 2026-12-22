// Offscreen document lifecycle and bounded recovery for local embeddings.
//
// Keeps offscreen document creation single-flight and handles the Transformers.js v4
// `webInitChain` / `webInferenceChain` poisoning edge case: if WebGPU passes pre-flight
// yet still throws inside ONNX Runtime and poisons WASM in the same JS realm, the
// offscreen worker reports `needsRealmReset: true`. This client closes and recreates
// the offscreen document at most once with `?skipWebGpu=1` so WASM starts in a fresh,
// unpoisoned realm and never enters a restart loop.

import type { EmbeddingSource } from "../lib/db";

export const OFFSCREEN_DOCUMENT_PATH = "src/offscreen/offscreen.html";
export const OFFSCREEN_SKIP_WEBGPU_QUERY = "?skipWebGpu=1";
export const SKIP_WEBGPU_SESSION_KEY = "exocortexSkipWebGpu";
export const MAX_REALM_RESETS = 1;

export interface EmbeddingResult {
  vector: number[];
  source: EmbeddingSource;
}

export interface OffscreenGenerateResponse {
  status?: string;
  vector?: number[];
  source?: string;
  needsRealmReset?: boolean;
  error?: string;
}

export interface OffscreenApi {
  hasDocument(): Promise<boolean>;
  createDocument(params: {
    url: string;
    reasons: unknown[];
    justification: string;
  }): Promise<void>;
  closeDocument(): Promise<void>;
  Reason?: {
    WORKERS?: unknown;
    BLOBS?: unknown;
  };
}

export interface SessionFlagStorage {
  get(keys: Record<string, unknown>): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface OffscreenEmbedderClientDeps {
  getOffscreen: () => OffscreenApi | undefined;
  sendGenerateEmbedding: (payload: { text: string; skipWebGpu?: boolean }) => Promise<OffscreenGenerateResponse | null>;
  sessionStorage?: SessionFlagStorage | null;
  maxRealmResets?: number;
  onModelEmbeddingSuccess?: () => void;
}

export interface OffscreenEmbedderClient {
  setupOffscreenDocument: () => Promise<void>;
  requestVectorEmbedding: (text: string) => Promise<EmbeddingResult>;
  isWebGpuSkipped: () => boolean;
  getRealmResetCount: () => number;
}

function offscreenUrl(skipWebGpu: boolean): string {
  return skipWebGpu ? `${OFFSCREEN_DOCUMENT_PATH}${OFFSCREEN_SKIP_WEBGPU_QUERY}` : OFFSCREEN_DOCUMENT_PATH;
}

function toEmbeddingResult(response: OffscreenGenerateResponse | null): EmbeddingResult {
  if (!response || response.status !== "success") {
    return { vector: [], source: "fallback" };
  }
  return {
    vector: Array.isArray(response.vector) ? response.vector : [],
    source: response.source === "model" ? "model" : "fallback"
  };
}

export function createOffscreenEmbedderClient(deps: OffscreenEmbedderClientDeps): OffscreenEmbedderClient {
  const maxRealmResets = Math.max(0, Math.floor(deps.maxRealmResets ?? MAX_REALM_RESETS));

  let offscreenSetupPromise: Promise<void> | null = null;
  let realmResetPromise: Promise<boolean> | null = null;
  let skipWebGpu = false;
  let skipWebGpuPersisted = false;
  let skipWebGpuLoaded = false;
  let skipWebGpuLoadPromise: Promise<void> | null = null;
  let realmResetCount = 0;

  async function ensureSkipWebGpuLoaded(): Promise<void> {
    if (skipWebGpuLoaded || !deps.sessionStorage) {
      skipWebGpuLoaded = true;
      return;
    }
    if (!skipWebGpuLoadPromise) {
      skipWebGpuLoadPromise = deps.sessionStorage
        .get({ [SKIP_WEBGPU_SESSION_KEY]: false })
        .then((stored) => {
          if (stored[SKIP_WEBGPU_SESSION_KEY] === true) {
            skipWebGpu = true;
            skipWebGpuPersisted = true;
          }
        })
        .catch(() => undefined)
        .finally(() => {
          skipWebGpuLoaded = true;
          skipWebGpuLoadPromise = null;
        });
    }
    await skipWebGpuLoadPromise;
  }

  async function persistSkipWebGpu(): Promise<void> {
    if (skipWebGpuPersisted || !deps.sessionStorage) return;
    skipWebGpuPersisted = true;
    await deps.sessionStorage.set({ [SKIP_WEBGPU_SESSION_KEY]: true }).catch(() => {
      skipWebGpuPersisted = false;
    });
  }

  async function createOffscreenIfMissing(offscreen: OffscreenApi): Promise<void> {
    if (!(await offscreen.hasDocument())) {
      await offscreen.createDocument({
        url: offscreenUrl(skipWebGpu),
        reasons: [offscreen.Reason?.WORKERS || offscreen.Reason?.BLOBS || "WORKERS"],
        justification: "Compute 384-dimensional vector embeddings for local cognitive state search"
      });
    }
  }

  async function setupOffscreenDocument(): Promise<void> {
    const offscreen = deps.getOffscreen();
    if (!offscreen) {
      // Requires the "offscreen" permission in the shipped manifest. Without it this
      // API is undefined and the whole embedding pipeline is dead — loudly, now.
      throw new Error("chrome.offscreen unavailable — the 'offscreen' permission is missing from the manifest");
    }

    await ensureSkipWebGpuLoaded();

    while (realmResetPromise) {
      await realmResetPromise;
    }

    if (!offscreenSetupPromise) {
      const setupPromise = (async () => {
        await createOffscreenIfMissing(offscreen);
      })().finally(() => {
        // Pointer-identity guard ensures a superseded setup never clears a newer one.
        if (offscreenSetupPromise === setupPromise) {
          offscreenSetupPromise = null;
        }
      });
      offscreenSetupPromise = setupPromise;
    }

    await offscreenSetupPromise;

    // If a reset began while our setup was in flight, wait for the fresh WASM-only
    // document to be ready before returning to callers.
    if (realmResetPromise) {
      await realmResetPromise;
    }
  }

  async function resetOffscreenForWasm(): Promise<boolean> {
    if (realmResetPromise) {
      return realmResetPromise;
    }
    if (realmResetCount >= maxRealmResets) {
      return false;
    }

    const offscreen = deps.getOffscreen();
    if (!offscreen) {
      return false;
    }

    realmResetCount += 1;
    skipWebGpu = true;
    skipWebGpuLoaded = true;
    const prevSetup = offscreenSetupPromise;
    offscreenSetupPromise = null;

    const resetPromise = (async () => {
      // Serialize behind any concurrent setupOffscreenDocument() so we never race
      // createDocument() against closeDocument().
      if (prevSetup) {
        await prevSetup.catch(() => undefined);
      }
      if (await offscreen.hasDocument()) {
        try {
          await offscreen.closeDocument();
        } catch (err) {
          // Handle TOCTOU if Chrome reclaimed/closed the document between
          // hasDocument() and closeDocument() ("No current offscreen document.").
          if (await offscreen.hasDocument()) {
            throw err;
          }
        }
      }
      await createOffscreenIfMissing(offscreen);
      return true;
    })()
      .catch((err) => {
        console.warn("[Exocortex] Failed to reset poisoned offscreen embedder document:", err);
        return false;
      })
      .finally(() => {
        if (realmResetPromise === resetPromise) {
          realmResetPromise = null;
        }
      });

    realmResetPromise = resetPromise;
    return resetPromise;
  }

  async function requestVectorEmbedding(text: string): Promise<EmbeddingResult> {
    try {
      await setupOffscreenDocument();
      const resetCountBeforeSend = realmResetCount;
      const response = await deps.sendGenerateEmbedding({ text, skipWebGpu });

      if (response?.status === "success" && response.source === "model") {
        deps.onModelEmbeddingSuccess?.();
        return toEmbeddingResult(response);
      }

      if (response?.needsRealmReset === true) {
        const didReset = (await resetOffscreenForWasm()) || (realmResetCount > resetCountBeforeSend && skipWebGpu);
        if (didReset) {
          await setupOffscreenDocument();
          const retryResponse = await deps.sendGenerateEmbedding({ text, skipWebGpu: true });
          const retryResult = toEmbeddingResult(retryResponse);
          if (retryResult.source === "model") {
            // Persist skipWebGpu to session storage ONLY after the post-reset WASM
            // retry proves healthy, so a transient offline cold start on a healthy
            // GPU does not disable WebGPU for the rest of the Chrome session.
            await persistSkipWebGpu();
            deps.onModelEmbeddingSuccess?.();
          }
          return retryResult;
        }
      } else if (response === null && (realmResetPromise || (realmResetCount > resetCountBeforeSend && skipWebGpu))) {
        // Another concurrent request closed the offscreen document to recover
        // from WebGPU poisoning while our message was in flight. Wait for the
        // reset if still running, then retry once on the fresh WASM-only document.
        const didReset = realmResetPromise ? await realmResetPromise : true;
        if (didReset) {
          await setupOffscreenDocument();
          const retryResponse = await deps.sendGenerateEmbedding({ text, skipWebGpu: true });
          const retryResult = toEmbeddingResult(retryResponse);
          if (retryResult.source === "model") {
            await persistSkipWebGpu();
            deps.onModelEmbeddingSuccess?.();
          }
          return retryResult;
        }
      }

      return toEmbeddingResult(response);
    } catch (err) {
      console.warn("[Exocortex] Embedding unavailable:", err);
      return { vector: [], source: "fallback" };
    }
  }

  return {
    setupOffscreenDocument,
    requestVectorEmbedding,
    isWebGpuSkipped: () => skipWebGpu,
    getRealmResetCount: () => realmResetCount
  };
}
