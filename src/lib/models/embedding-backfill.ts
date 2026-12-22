// Bounded, idempotent backfill for stale non-model embeddings (`source !== "model"`).
//
// Frames captured while the ONNX runtime or model was unavailable were persisted with
// `source: "fallback"` (or legacy `undefined` before schema v7) so semantic search
// excludes them from cosine rescoring. Once the real MiniLM model is available, this
// pass upgrades those rows in place — bounded per batch, concurrency 1, never writing
// a fallback vector back over a stale row, and honoring retention + privacy rules.

import {
  db,
  getRetentionCutoff,
  getRetentionMaxAgeDays,
  type EmbeddingSource,
  type ExocortexDatabase,
  type FrameRecord,
  type PageTextRecord
} from "../db";
import { isUrlBlocked } from "../../content/privacy";

export const EXPECTED_EMBEDDING_DIMENSION = 384;
export const DEFAULT_BACKFILL_BATCH_SIZE = 10;
export const DEFAULT_BACKFILL_COOLDOWN_MS = 5 * 60 * 1000;
export const DEFAULT_BACKFILL_CONTINUE_DELAY_MS = 5_000;
export const DEFAULT_BACKFILL_STARTUP_DELAY_MS = 10_000;

export interface BackfillEmbedResult {
  vector: number[];
  source: EmbeddingSource;
}

export interface ReembedStaleOptions {
  /** Embeds text using the live model; non-`"model"` results abort the batch cleanly. */
  embed: (text: string) => Promise<BackfillEmbedResult>;
  /** Maximum number of stale rows to attempt embedding in one pass. */
  batchSize?: number;
  /** Retention window in days (defaults to `getRetentionMaxAgeDays()`). */
  maxAgeDays?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
  /** Optional database override (defaults to `db`). */
  database?: ExocortexDatabase;
  /** Optional pause between items so active captures and UI searches are not starved. */
  yieldMs?: number;
}

export interface ReembedStaleResult {
  scanned: number;
  upgraded: number;
  skippedOrphaned: number;
  skippedNoText: number;
  skippedBlocked: number;
  skippedExpired: number;
  aborted: boolean;
  abortReason?: string;
  hasMore: boolean;
}

function stripPlaceholderText(value: string | undefined | null): string {
  const trimmed = (value ?? "").trim();
  return trimmed.toLowerCase() === "untitled page" ? "" : trimmed;
}

export function buildFrameEmbeddingText(
  frame: Pick<FrameRecord, "title" | "summary">,
  pageText?: Pick<PageTextRecord, "excerpt" | "textContent"> | null
): string {
  const parts: string[] = [];
  const title = stripPlaceholderText(frame.title);
  if (title) parts.push(title);

  const excerpt = stripPlaceholderText(pageText?.excerpt ?? frame.summary);
  if (excerpt && excerpt !== title) parts.push(excerpt);

  const body = stripPlaceholderText(pageText?.textContent);
  if (body && body !== excerpt && body !== title) parts.push(body);

  return parts.join(" ").trim();
}

export async function hasStaleFallbackRows(options?: {
  maxAgeDays?: number;
  now?: () => number;
  database?: ExocortexDatabase;
}): Promise<boolean> {
  const database = options?.database ?? db;
  const now = options?.now ?? (() => Date.now());
  const maxAgeDays = options?.maxAgeDays ?? getRetentionMaxAgeDays();
  const cutoff = getRetentionCutoff(now(), maxAgeDays);

  const staleRow = await database.embeddings
    .where("createdAt")
    .aboveOrEqual(cutoff)
    .reverse()
    .filter((row) => row.source !== "model")
    .first();
  return staleRow !== undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Re-embeds stale (`source !== "model"`) embedding rows in place using the real model.
 *
 * Processes newest rows first, sequentially (concurrency 1), up to `batchSize` embed
 * attempts per call. Stops immediately without modifying the row if the embedder throws
 * or returns a fallback/invalid vector.
 */
export async function reembedStaleFallbackRows(options: ReembedStaleOptions): Promise<ReembedStaleResult> {
  const database = options.database ?? db;
  const now = options.now ?? (() => Date.now());
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_BACKFILL_BATCH_SIZE));
  const yieldMs = Math.max(0, Math.floor(options.yieldMs ?? 0));
  const maxAgeDays = options.maxAgeDays ?? getRetentionMaxAgeDays();
  const cutoff = getRetentionCutoff(now(), maxAgeDays);

  const candidates = await database.embeddings
    .where("createdAt")
    .aboveOrEqual(cutoff)
    .reverse()
    .filter((row) => row.source !== "model")
    .toArray();

  let scanned = 0;
  let attempted = 0;
  let upgraded = 0;
  let skippedOrphaned = 0;
  let skippedNoText = 0;
  let skippedBlocked = 0;
  let skippedExpired = 0;
  let aborted = false;
  let abortReason: string | undefined;
  let hasMore = false;

  for (const row of candidates) {
    const frame = await database.frames.get(row.frameId);
    if (!frame) {
      scanned += 1;
      skippedOrphaned += 1;
      continue;
    }

    if (frame.timestamp < cutoff) {
      scanned += 1;
      skippedExpired += 1;
      continue;
    }

    if (frame.url && isUrlBlocked(frame.url)) {
      scanned += 1;
      skippedBlocked += 1;
      continue;
    }

    // `page_text` stores only the latest visit per URL. Join it ONLY when its
    // capture clock matches this frame so older frames are never embedded with
    // text from a different visit to the same URL.
    const rawPageText = frame.url ? await database.page_text.where("url").equals(frame.url).first() : undefined;
    const pageText = rawPageText && rawPageText.parsedAt === frame.timestamp ? rawPageText : undefined;
    const text = buildFrameEmbeddingText(frame, pageText);
    if (!text) {
      scanned += 1;
      skippedNoText += 1;
      continue;
    }

    if (attempted >= batchSize) {
      hasMore = true;
      break;
    }

    scanned += 1;
    attempted += 1;

    let embedded: BackfillEmbedResult;
    try {
      embedded = await options.embed(text);
    } catch (err) {
      aborted = true;
      abortReason = err instanceof Error ? err.message : String(err);
      break;
    }

    if (
      embedded.source !== "model" ||
      !Array.isArray(embedded.vector) ||
      embedded.vector.length !== EXPECTED_EMBEDDING_DIMENSION ||
      !embedded.vector.every((value) => Number.isFinite(value))
    ) {
      aborted = true;
      abortReason =
        embedded.source !== "model"
          ? "embedder returned fallback vector"
          : embedded.vector?.length !== EXPECTED_EMBEDDING_DIMENSION
            ? `invalid embedding dimension: ${embedded.vector?.length ?? 0}`
            : "embedder returned non-finite vector values";
      break;
    }

    // Re-check frame existence before writing so a concurrent retention prune
    // is never resurrected by a slow embedding call.
    const stillPresent = await database.frames.get(row.frameId);
    if (!stillPresent) {
      skippedOrphaned += 1;
      continue;
    }

    const updatedVector = new Float32Array(embedded.vector);
    // Preserve the original capture clock so retention pruning (which deletes
    // embeddings strictly by `createdAt < cutoff`) never doubles retention or
    // leaves orphaned vectors behind after the parent frame expires.
    const preservedCreatedAt =
      typeof row.createdAt === "number" && Number.isFinite(row.createdAt)
        ? Math.min(row.createdAt, stillPresent.timestamp)
        : stillPresent.timestamp;

    if (row.id !== undefined) {
      const updated = await database.embeddings.update(row.id, {
        vector: updatedVector,
        dimension: EXPECTED_EMBEDDING_DIMENSION,
        createdAt: preservedCreatedAt,
        source: "model"
      });
      if (updated === 0) {
        skippedOrphaned += 1;
        continue;
      }
    } else {
      await database.embeddings.put({
        frameId: row.frameId,
        vector: updatedVector,
        dimension: EXPECTED_EMBEDDING_DIMENSION,
        createdAt: preservedCreatedAt,
        source: "model"
      });
    }

    upgraded += 1;

    if (yieldMs > 0 && attempted < batchSize) {
      await sleep(yieldMs);
    }
  }

  return {
    scanned,
    upgraded,
    skippedOrphaned,
    skippedNoText,
    skippedBlocked,
    skippedExpired,
    aborted,
    abortReason,
    hasMore
  };
}

export interface StaleEmbeddingBackfillSchedulerDeps {
  embed: (text: string) => Promise<BackfillEmbedResult>;
  /** Called before scanning Dexie; returning false skips the pass (e.g. unreadable retention setting). */
  beforeRun?: () => Promise<boolean>;
  batchSize?: number;
  cooldownMs?: number;
  continueDelayMs?: number;
  yieldMs?: number;
  maxAgeDays?: () => number;
  now?: () => number;
  database?: ExocortexDatabase;
}

export interface StaleEmbeddingBackfillScheduler {
  schedule: (delayMs?: number) => void;
  runNow: () => Promise<ReembedStaleResult | null>;
  notifyEmbedderHealthy: () => void;
  /** Marks the store as potentially containing stale rows again (e.g. after persisting a fallback vector). */
  markDirty: () => void;
  isKnownClean: () => boolean;
  stop: () => void;
}

/**
 * Single-flight, cooldown-guarded background runner for `reembedStaleFallbackRows`.
 *
 * Never wakes the embedder when there are no stale rows, tracks a clean-scan flag
 * so steady-state live embeddings do not re-scan Dexie, enforces concurrency 1,
 * backs off after an aborted pass instead of spinning, and yields between batches.
 */
export function createStaleEmbeddingBackfillScheduler(
  deps: StaleEmbeddingBackfillSchedulerDeps
): StaleEmbeddingBackfillScheduler {
  const now = deps.now ?? (() => Date.now());
  const cooldownMs = Math.max(0, Math.floor(deps.cooldownMs ?? DEFAULT_BACKFILL_COOLDOWN_MS));
  const continueDelayMs = Math.max(0, Math.floor(deps.continueDelayMs ?? DEFAULT_BACKFILL_CONTINUE_DELAY_MS));
  const batchSize = deps.batchSize ?? DEFAULT_BACKFILL_BATCH_SIZE;
  const yieldMs = deps.yieldMs ?? 50;

  let inFlight: Promise<ReembedStaleResult | null> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cooldownUntil = 0;
  let knownClean = false;
  let dirtyGeneration = 0;

  function clearPendingTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function schedule(delayMs: number = DEFAULT_BACKFILL_STARTUP_DELAY_MS): void {
    if (knownClean || inFlight !== null || timer !== null) return;
    if (now() < cooldownUntil) return;

    const waitMs = Math.max(0, Math.floor(delayMs));
    timer = setTimeout(() => {
      timer = null;
      void runNow();
    }, waitMs);
  }

  async function runNow(): Promise<ReembedStaleResult | null> {
    if (inFlight !== null) {
      return inFlight;
    }
    if (knownClean || now() < cooldownUntil) {
      return null;
    }

    clearPendingTimer();

    const startGeneration = dirtyGeneration;
    let ranScan = false;

    inFlight = (async () => {
      try {
        if (deps.beforeRun) {
          const ok = await deps.beforeRun();
          if (!ok) return null;
        }

        ranScan = true;
        const maxAgeDays = deps.maxAgeDays ? deps.maxAgeDays() : getRetentionMaxAgeDays();
        const hasStale = await hasStaleFallbackRows({
          maxAgeDays,
          now,
          database: deps.database
        });
        if (!hasStale) {
          if (dirtyGeneration === startGeneration) {
            knownClean = true;
          }
          return null;
        }

        const result = await reembedStaleFallbackRows({
          embed: deps.embed,
          batchSize,
          maxAgeDays,
          now,
          database: deps.database,
          yieldMs
        });

        if (result.aborted) {
          cooldownUntil = now() + cooldownMs;
        } else if (!result.hasMore && dirtyGeneration === startGeneration) {
          knownClean = true;
        }
        return result;
      } catch (err) {
        console.warn("[Exocortex] Stale embedding backfill failed:", err);
        cooldownUntil = now() + cooldownMs;
        return null;
      } finally {
        inFlight = null;
      }
    })();

    const result = await inFlight;
    if (
      ranScan &&
      (!result || !result.aborted) &&
      ((result && result.hasMore && result.upgraded > 0) || dirtyGeneration !== startGeneration)
    ) {
      schedule(continueDelayMs);
    }
    return result;
  }

  function notifyEmbedderHealthy(): void {
    cooldownUntil = 0;
  }

  function markDirty(): void {
    dirtyGeneration += 1;
    knownClean = false;
  }

  function stop(): void {
    clearPendingTimer();
  }

  return {
    schedule,
    runNow,
    notifyEmbedderHealthy,
    markDirty,
    isKnownClean: () => knownClean,
    stop
  };
}
