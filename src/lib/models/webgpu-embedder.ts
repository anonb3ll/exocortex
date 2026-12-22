// Transformers.js v4 embedding path shared by the live offscreen document and
// the benchmark harness. Browser runtimes use WebGPU when available and WASM
// otherwise; Bun/Node uses the CPU provider supported by its runtime bundle.
//
// Finding worth recording: @huggingface/transformers v4 ships two different
// runtimes and they support different device sets. The browser bundle (used
// by an extension offscreen document, backed by onnxruntime-web) accepts
// "webgpu" and "wasm". The Node/Bun bundle actually loaded here in a non-
// browser context (backed by onnxruntime-node) only accepts "cpu"/"cuda" —
// passing "wasm" or "webgpu" to it throws "Unsupported device". So the real
// fallback ladder is environment-dependent, not just device-dependent:
//   browser-like runtime (window or a worker's importScripts): webgpu -> wasm
//   node-like runtime (this benchmark harness, its tests, Bun): cpu only
// This module picks the ladder for the runtime it's actually in rather than
// assuming "wasm" is a universal floor.

export type EmbeddingBackend = "webgpu" | "wasm" | "cpu";

export interface EmbedResult {
  vector: number[];
  dimension: number;
  backend: EmbeddingBackend;
  durationMs: number;
}

const MODEL_ID = "Xenova/all-MiniLM-L6-v2";
const EXPECTED_DIMENSION = 384;

// Resource limits: bound both the amount of text sent to the model and how
// long a single embed call is allowed to run before we treat it as failed.
export const MAX_INPUT_CHARS = 8000;
export const EMBED_TIMEOUT_MS = 15000;

export function isWebGpuAvailable(): boolean {
  return typeof navigator !== "undefined" && "gpu" in navigator && (navigator as any).gpu != null;
}

/** True in an extension offscreen document / content script / worker; false under Bun or plain Node. */
export function isBrowserLikeRuntime(): boolean {
  return typeof window !== "undefined" || typeof importScripts === "function";
}

/** Runtime ladder before demotions — best device first for this environment. */
export function runtimeLadder(): EmbeddingBackend[] {
  if (isBrowserLikeRuntime()) {
    return isWebGpuAvailable() ? ["webgpu", "wasm"] : ["wasm"];
  }
  return ["cpu"];
}

export type EmbeddingPipeline = (
  text: string,
  opts: { pooling: string; normalize: boolean }
) => Promise<{ data: Float32Array; dispose?: () => void }>;

export type PipelineLoader = (backend: EmbeddingBackend) => Promise<EmbeddingPipeline>;

const pipelineCache = new Map<EmbeddingBackend, Promise<EmbeddingPipeline>>();

/**
 * Backends that failed after a usable lower rung remained. Remembered for the
 * process lifetime so a broken WebGPU session (device loss, repeated timeouts)
 * does not burn the full embed timeout on every subsequent capture.
 */
const demotedBackends = new Set<EmbeddingBackend>();

/**
 * True when a WebGPU failure inside Transformers.js (after pre-flight passed)
 * was followed by a WASM failure in the same browser-like JS realm.
 *
 * Transformers.js v4 chains web session creation (`webInitChain = webInitChain.then(load)`)
 * and inference (`webInferenceChain = webInferenceChain.then(run)`) without a rejection
 * handler, so once a WebGPU session rejects inside that chain every subsequent WASM call
 * in the same realm rejects with the same error. Callers (the offscreen worker + service
 * worker) use this flag to recreate the offscreen document once with WebGPU skipped.
 */
let realmPoisoned = false;
let customPipelineLoader: PipelineLoader | null = null;

class WebGpuPreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebGpuPreflightError";
  }
}

export function demoteBackend(backend: EmbeddingBackend): void {
  demotedBackends.add(backend);
}

export function isBackendDemoted(backend: EmbeddingBackend): boolean {
  return demotedBackends.has(backend);
}

export function isEmbedderRealmPoisoned(): boolean {
  return realmPoisoned;
}

/** Test/harness helper — injects a mock pipeline loader without touching production paths. */
export function setPipelineLoaderForTests(loader: PipelineLoader | null): void {
  customPipelineLoader = loader;
  pipelineCache.clear();
}

/** Test/harness helper — clears demotions, poison state, loader overrides, and the pipeline cache. */
export function resetEmbedderRuntimeState(): void {
  demotedBackends.clear();
  pipelineCache.clear();
  realmPoisoned = false;
  customPipelineLoader = null;
}

/**
 * Probes WebGPU adapter + device creation before entering Transformers.js.
 *
 * Checking only `requestAdapter()` is not enough: on blocklisted/headless GPUs
 * an adapter can be returned whose `requestDevice()` rejects or returns null.
 * Failing here avoids ever entering Transformers.js's `webInitChain`, keeping
 * the WASM fallback clean in the same realm.
 */
export async function probeWebGpuDevice(): Promise<boolean> {
  if (!isWebGpuAvailable()) return false;
  const gpu = (navigator as any).gpu;
  if (typeof gpu?.requestAdapter !== "function") return false;
  let device: { destroy?: () => void } | null | undefined;
  try {
    const adapter = await gpu.requestAdapter();
    if (!adapter || typeof adapter.requestDevice !== "function") return false;
    device = await adapter.requestDevice();
    return Boolean(device);
  } catch {
    return false;
  } finally {
    try {
      device?.destroy?.();
    } catch {
      // Ignore cleanup errors on a failed or already-lost probe device.
    }
  }
}

/** Drop demoted backends; if that would empty the ladder, keep the original floor. */
export function applyDemotions(ladder: EmbeddingBackend[]): EmbeddingBackend[] {
  const filtered = ladder.filter((backend) => !demotedBackends.has(backend));
  return filtered.length > 0 ? filtered : ladder;
}

/** The ordered list of devices worth trying in the current runtime, best first. */
export function fallbackLadder(): EmbeddingBackend[] {
  return applyDemotions(runtimeLadder());
}

export interface OrtRuntimePaths {
  mjs: string;
  wasm: string;
}

let ortRuntimePaths: OrtRuntimePaths | undefined;

/**
 * Point ONNX Runtime at files shipped inside the extension. By default
 * Transformers.js loads them from a CDN (or re-wraps them in a blob: URL),
 * and the MV3 `script-src 'self'` CSP blocks both, which left every embedding
 * on the hash fallback.
 */
export function useBundledOrtRuntime(paths: OrtRuntimePaths): void {
  ortRuntimePaths = paths;
}

async function defaultPipelineLoader(backend: EmbeddingBackend): Promise<EmbeddingPipeline> {
  const { pipeline, env } = await import("@huggingface/transformers");
  env.allowLocalModels = false;
  if (ortRuntimePaths) {
    env.useWasmCache = false;
    env.backends.onnx.wasm!.wasmPaths = ortRuntimePaths;
  }
  // The browser Cache API only exists in an actual browser/extension
  // context (offscreen document). This module also runs under Bun for
  // the benchmark harness and its tests, where `caches` is undefined.
  env.useBrowserCache = typeof caches !== "undefined";
  const extractor = await pipeline("feature-extraction", MODEL_ID, { device: backend });
  return extractor as unknown as EmbeddingPipeline;
}

async function loadPipeline(backend: EmbeddingBackend): Promise<EmbeddingPipeline> {
  let cached = pipelineCache.get(backend);
  if (cached) return cached;

  cached = (async () => {
    // Fail before ONNX Runtime does: Transformers.js chains web session
    // creation on one promise (`webInitChain`), so a rejected WebGPU session
    // also rejects the WASM attempt that follows it. Probe both adapter and
    // device creation (releasing the probe device immediately) before entering
    // Transformers.js.
    if (backend === "webgpu" && !(await probeWebGpuDevice())) {
      throw new WebGpuPreflightError("no WebGPU adapter/device");
    }
    const loader = customPipelineLoader ?? defaultPipelineLoader;
    return loader(backend);
  })();

  // Don't let a transient failure (e.g. a flaky model download) permanently
  // poison the cache for this backend: evict the rejected entry so the next
  // call gets a fresh attempt instead of reusing the same rejection forever.
  cached.catch(() => {
    if (pipelineCache.get(backend) === cached) pipelineCache.delete(backend);
  });

  pipelineCache.set(backend, cached);
  return cached;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function embedWithBackend(text: string, backend: EmbeddingBackend): Promise<EmbedResult> {
  const started = typeof performance !== "undefined" ? performance.now() : Date.now();
  const extractor = await withTimeout(loadPipeline(backend), EMBED_TIMEOUT_MS, `${backend} model load`);
  const inference = extractor(text, { pooling: "mean", normalize: true });
  let output: Awaited<typeof inference>;
  try {
    output = await withTimeout(inference, EMBED_TIMEOUT_MS, `${backend} embed call`);
  } catch (err) {
    // The timeout won the race; the inference is still running in the
    // background. Dispose its tensor whenever it eventually settles so a
    // slow WebGPU/WASM call can't leak ONNX heap allocations in the
    // long-running offscreen context. Attached only here (not on the
    // success path) since `.then` handlers on the same promise fire in
    // registration order — attaching it unconditionally would dispose the
    // tensor before the success path below finishes reading `.data`.
    inference.then((result) => result.dispose?.(), () => {});
    throw err;
  }
  const vector = Array.from(output.data);
  const ended = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (output.dispose) output.dispose();

  if (vector.length !== EXPECTED_DIMENSION) {
    throw new Error(`${backend} produced a ${vector.length}-dim vector, expected ${EXPECTED_DIMENSION}`);
  }

  return { vector, dimension: vector.length, backend, durationMs: ended - started };
}

/**
 * Embeds text on the best device this runtime supports, falling back down
 * the ladder (fallbackLadder()) on any failure of a higher rung. Only
 * throws for input validation or exhausting the whole ladder — the last
 * rung (wasm in a browser, cpu in Node/Bun) is the floor with nothing left
 * to fall back to.
 */
export async function embedWithFallback(text: string): Promise<EmbedResult> {
  const cleaned = (text ?? "").trim();
  if (!cleaned) {
    throw new Error("embedWithFallback: text must be non-empty");
  }
  const bounded = cleaned.length > MAX_INPUT_CHARS ? cleaned.slice(0, MAX_INPUT_CHARS) : cleaned;

  const ladder = fallbackLadder();
  let lastErr: unknown;
  let webgpuEnteredTransformersAndFailed = false;
  for (let i = 0; i < ladder.length; i++) {
    const backend = ladder[i];
    try {
      return await embedWithBackend(bounded, backend);
    } catch (err) {
      lastErr = err;
      if (backend === "webgpu" && !(err instanceof WebGpuPreflightError)) {
        webgpuEnteredTransformersAndFailed = true;
      }
      const isLastRung = i === ladder.length - 1;
      if (isLastRung) {
        if (backend === "wasm" && webgpuEnteredTransformersAndFailed && isBrowserLikeRuntime()) {
          // A WebGPU failure inside Transformers.js can reject its module-private
          // `webInitChain` / `webInferenceChain` with no rejection handler, which
          // poisons the subsequent WASM attempt in this JS realm.
          realmPoisoned = true;
        }
        throw err;
      }
      // A constructed pipeline can still fail inference repeatedly (device loss,
      // timeouts). Demote so later requests skip straight to the next rung.
      demoteBackend(backend);
      console.warn(`[webgpu-embedder] ${backend} path failed, falling back to ${ladder[i + 1]}:`, err);
    }
  }
  // Unreachable (ladder is always non-empty), but keeps TypeScript honest.
  throw lastErr;
}
