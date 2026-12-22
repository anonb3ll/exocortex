import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { db, setRetentionMaxAgeDays } from "../src/lib/db";
import { hybridVectorSearch } from "../src/lib/models/vector-search";
import {
  buildFrameEmbeddingText,
  createStaleEmbeddingBackfillScheduler,
  EXPECTED_EMBEDDING_DIMENSION,
  hasStaleFallbackRows,
  reembedStaleFallbackRows
} from "../src/lib/models/embedding-backfill";

const DIM = EXPECTED_EMBEDDING_DIMENSION;

function unitVector(axis: number): number[] {
  const vec = new Array<number>(DIM).fill(0);
  vec[axis % DIM] = 1;
  return vec;
}

function unitFloat32(axis: number): Float32Array {
  return new Float32Array(unitVector(axis));
}

async function clearTables(): Promise<void> {
  await Promise.all([db.frames.clear(), db.embeddings.clear(), db.page_text.clear()]);
}

describe("embedding-backfill: buildFrameEmbeddingText", () => {
  test("combines title, summary/excerpt, and page text without duplicating identical text", () => {
    expect(buildFrameEmbeddingText({ title: "Docs", summary: "Docs" }, null)).toBe("Docs");
    expect(
      buildFrameEmbeddingText(
        { title: "Rust ownership", summary: "Short summary" },
        { excerpt: "Richer excerpt", textContent: "Full body text" }
      )
    ).toBe("Rust ownership Richer excerpt Full body text");
    expect(buildFrameEmbeddingText({ title: "   ", summary: "" }, null)).toBe("");
    // Placeholder "Untitled Page" (any case/whitespace) must be treated as empty text.
    expect(buildFrameEmbeddingText({ title: "Untitled Page", summary: "Untitled Page" }, null)).toBe("");
    expect(buildFrameEmbeddingText({ title: "  untitled page  ", summary: "UNTITLED PAGE" }, null)).toBe("");
    expect(buildFrameEmbeddingText({ title: "Untitled Page", summary: "Real summary text" }, null)).toBe(
      "Real summary text"
    );
  });
});

describe("embedding-backfill: reembedStaleFallbackRows", () => {
  beforeEach(async () => {
    setRetentionMaxAgeDays(null);
    await clearTables();
  });

  afterEach(() => {
    setRetentionMaxAgeDays(null);
  });

  test("upgrades both 'fallback' and legacy undefined rows to 'model' and unlocks vector search matches", async () => {
    const baseTime = 1_750_000_000_000;
    const updatedTime = baseTime + 60_000;

    // Paraphrase frames sharing zero query keywords with "canine companion" / "feline friend"
    const dogFrameId = await db.frames.add({
      url: "https://example.test/dog",
      title: "Caring for your dog",
      summary: "Grooming and feeding a puppy",
      dwellTime: 30,
      timestamp: baseTime
    });
    const catFrameId = await db.frames.add({
      url: "https://example.test/cat",
      title: "Indoor cat enrichment",
      summary: "Scratching posts and laser toys",
      dwellTime: 30,
      timestamp: baseTime + 1_000
    });
    const alreadyModelId = await db.frames.add({
      url: "https://example.test/taxes",
      title: "Quarterly tax filing",
      summary: "Corporate accounting",
      dwellTime: 30,
      timestamp: baseTime + 2_000
    });

    await db.page_text.put({
      url: "https://example.test/dog",
      title: "Caring for your dog",
      excerpt: "Daily puppy checklist",
      textContent: "Walks, training, and veterinary visits",
      length: 37,
      parsedAt: baseTime
    });

    const dogEmbId = await db.embeddings.add({
      frameId: dogFrameId,
      vector: unitFloat32(99),
      dimension: DIM,
      createdAt: baseTime,
      source: "fallback"
    });
    const catEmbId = await db.embeddings.add({
      frameId: catFrameId,
      vector: unitFloat32(98),
      dimension: DIM,
      createdAt: baseTime + 1_000
      // Legacy pre-v7 row with `source === undefined`.
    } as never);
    const modelEmbId = await db.embeddings.add({
      frameId: alreadyModelId,
      vector: unitFloat32(5),
      dimension: DIM,
      createdAt: baseTime + 2_000,
      source: "model"
    });

    // Before backfill, neither paraphrase matches via vector search.
    const before = await hybridVectorSearch({
      queryVector: unitFloat32(0),
      queryText: "canine companion",
      limit: 5,
      maxAgeDays: 3650
    });
    expect(before.find((r) => r.frameId === dogFrameId)).toBeUndefined();

    const embeddedInputs: string[] = [];
    const result = await reembedStaleFallbackRows({
      now: () => updatedTime,
      embed: async (text) => {
        embeddedInputs.push(text);
        if (text.includes("puppy")) return { vector: unitVector(0), source: "model" };
        if (text.includes("cat")) return { vector: unitVector(1), source: "model" };
        return { vector: unitVector(2), source: "model" };
      }
    });

    expect(result).toEqual({
      scanned: 2,
      upgraded: 2,
      skippedOrphaned: 0,
      skippedNoText: 0,
      skippedBlocked: 0,
      skippedExpired: 0,
      aborted: false,
      abortReason: undefined,
      hasMore: false
    });

    // Uses richer page_text when present, and never touches the already-model row.
    expect(embeddedInputs.some((t) => t.includes("Daily puppy checklist") && t.includes("veterinary visits"))).toBe(true);
    expect(embeddedInputs.some((t) => t.includes("Quarterly tax filing"))).toBe(false);

    const updatedDog = await db.embeddings.get(dogEmbId);
    const updatedCat = await db.embeddings.get(catEmbId);
    const untouchedModel = await db.embeddings.get(modelEmbId);

    expect(updatedDog?.id).toBe(dogEmbId);
    expect(updatedDog?.frameId).toBe(dogFrameId);
    expect(updatedDog?.source).toBe("model");
    // Must stay pinned to the original capture clock so retention pruning does not drift.
    expect(updatedDog?.createdAt).toBe(baseTime);
    expect(updatedDog?.dimension).toBe(DIM);
    expect(updatedDog?.vector).toBeInstanceOf(Float32Array);
    expect(updatedDog?.vector[0]).toBe(1);

    expect(updatedCat?.id).toBe(catEmbId);
    expect(updatedCat?.frameId).toBe(catFrameId);
    expect(updatedCat?.source).toBe("model");
    expect(updatedCat?.createdAt).toBe(baseTime + 1_000);
    expect(updatedCat?.vector[1]).toBe(1);

    // Existing model row is untouched (original createdAt and vector preserved).
    expect(untouchedModel?.source).toBe("model");
    expect(untouchedModel?.createdAt).toBe(baseTime + 2_000);
    expect(untouchedModel?.vector[5]).toBe(1);

    // After backfill, both upgraded frames appear as real "vector" matches in hybridVectorSearch.
    const afterDog = await hybridVectorSearch({
      queryVector: unitFloat32(0),
      queryText: "canine companion",
      limit: 5,
      maxAgeDays: 3650
    });
    expect(afterDog[0]?.frameId).toBe(dogFrameId);
    expect(afterDog[0]?.matchKind).toBe("vector");
    expect(afterDog[0]?.cosineSimilarity).toBeGreaterThan(0.99);

    const afterCat = await hybridVectorSearch({
      queryVector: unitFloat32(1),
      queryText: "feline friend",
      limit: 5,
      maxAgeDays: 3650
    });
    expect(afterCat[0]?.frameId).toBe(catFrameId);
    expect(afterCat[0]?.matchKind).toBe("vector");
    expect(afterCat[0]?.cosineSimilarity).toBeGreaterThan(0.99);

    // Running again is idempotent (0 stale rows left).
    expect(await hasStaleFallbackRows({ now: () => updatedTime })).toBe(false);
  });

  test("aborts cleanly without overwriting fallback rows when embedder returns fallback or throws", async () => {
    const now = Date.now();
    const frameA = await db.frames.add({
      url: "https://example.test/a",
      title: "Page A",
      summary: "Summary A",
      timestamp: now
    });
    const frameB = await db.frames.add({
      url: "https://example.test/b",
      title: "Page B",
      summary: "Summary B",
      timestamp: now + 1_000
    });

    const originalVecA = unitFloat32(10);
    const originalVecB = unitFloat32(11);
    const embA = await db.embeddings.add({
      frameId: frameA,
      vector: originalVecA,
      dimension: DIM,
      createdAt: now,
      source: "fallback"
    });
    const embB = await db.embeddings.add({
      frameId: frameB,
      vector: originalVecB,
      dimension: DIM,
      createdAt: now + 1_000,
      source: "fallback"
    });

    // Case 1: embedder returns a fallback vector -> aborts immediately on first row
    let calls = 0;
    const fallbackRes = await reembedStaleFallbackRows({
      now: () => now + 5_000,
      embed: async () => {
        calls += 1;
        return { vector: unitVector(0), source: "fallback" };
      }
    });

    expect(calls).toBe(1);
    expect(fallbackRes.aborted).toBe(true);
    expect(fallbackRes.upgraded).toBe(0);
    expect((await db.embeddings.get(embA))?.source).toBe("fallback");
    expect((await db.embeddings.get(embA))?.vector[10]).toBe(1);
    expect((await db.embeddings.get(embB))?.source).toBe("fallback");
    expect((await db.embeddings.get(embB))?.vector[11]).toBe(1);

    // Case 2: embedder throws -> aborts cleanly on first row, leaves rows untouched
    calls = 0;
    const throwRes = await reembedStaleFallbackRows({
      now: () => now + 5_000,
      embed: async () => {
        calls += 1;
        throw new Error("model offline");
      }
    });

    expect(calls).toBe(1);
    expect(throwRes.aborted).toBe(true);
    expect(throwRes.abortReason).toContain("model offline");
    expect(throwRes.upgraded).toBe(0);
    expect((await db.embeddings.get(embB))?.source).toBe("fallback");
    expect((await db.embeddings.get(embB))?.createdAt).toBe(now + 1_000);
  });

  test("skips orphaned, empty-text, privacy-blocked, and expired rows without starving valid rows", async () => {
    const now = Date.now();
    const expiredTs = now - 10 * 24 * 60 * 60 * 1000;

    // 1. Orphaned embedding (missing frame)
    await db.embeddings.add({
      frameId: 999_999,
      vector: unitFloat32(1),
      dimension: DIM,
      createdAt: now + 5_000,
      source: "fallback"
    });

    // 2. Frame with empty embeddable text
    const emptyFrameId = await db.frames.add({
      url: "https://example.test/empty",
      title: "   ",
      summary: "",
      timestamp: now + 4_000
    });
    await db.embeddings.add({
      frameId: emptyFrameId,
      vector: unitFloat32(2),
      dimension: DIM,
      createdAt: now + 4_000,
      source: "fallback"
    });

    // 3. Privacy-blocked URL
    const blockedFrameId = await db.frames.add({
      url: "https://chase.com/accounts",
      title: "Account Summary",
      summary: "Private balance",
      timestamp: now + 3_000
    });
    await db.embeddings.add({
      frameId: blockedFrameId,
      vector: unitFloat32(3),
      dimension: DIM,
      createdAt: now + 3_000,
      source: "fallback"
    });

    // 4. Frame whose timestamp is outside retention window even if embedding createdAt is recent
    const expiredFrameId = await db.frames.add({
      url: "https://example.test/old",
      title: "Expired article",
      summary: "Old summary",
      timestamp: expiredTs
    });
    await db.embeddings.add({
      frameId: expiredFrameId,
      vector: unitFloat32(4),
      dimension: DIM,
      createdAt: now + 2_000,
      source: "fallback"
    });

    // 5. Valid row behind all the skipped rows
    const validFrameId = await db.frames.add({
      url: "https://example.test/valid",
      title: "Valid engineering note",
      summary: "Distributed systems notes",
      timestamp: now + 1_000
    });
    const validEmbId = await db.embeddings.add({
      frameId: validFrameId,
      vector: unitFloat32(5),
      dimension: DIM,
      createdAt: now + 1_000,
      source: "fallback"
    });

    const embeddedTexts: string[] = [];
    const result = await reembedStaleFallbackRows({
      batchSize: 1,
      maxAgeDays: 7,
      now: () => now + 10_000,
      embed: async (text) => {
        embeddedTexts.push(text);
        return { vector: unitVector(0), source: "model" };
      }
    });

    expect(result).toEqual({
      scanned: 5,
      upgraded: 1,
      skippedOrphaned: 1,
      skippedNoText: 1,
      skippedBlocked: 1,
      skippedExpired: 1,
      aborted: false,
      abortReason: undefined,
      hasMore: false
    });
    expect(embeddedTexts).toEqual(["Valid engineering note Distributed systems notes"]);
    expect((await db.embeddings.get(validEmbId))?.source).toBe("model");
  });

  test("enforces batchSize bound and reports hasMore accurately across passes", async () => {
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      const frameId = await db.frames.add({
        url: `https://example.test/page-${i}`,
        title: `Page ${i}`,
        summary: `Notes for page ${i}`,
        timestamp: now + i * 1_000
      });
      await db.embeddings.add({
        frameId,
        vector: unitFloat32(20 + i),
        dimension: DIM,
        createdAt: now + i * 1_000,
        source: "fallback"
      });
    }

    const pass1 = await reembedStaleFallbackRows({
      batchSize: 2,
      now: () => now + 10_000,
      embed: async () => ({ vector: unitVector(0), source: "model" })
    });
    expect(pass1.upgraded).toBe(2);
    expect(pass1.hasMore).toBe(true);

    const pass2 = await reembedStaleFallbackRows({
      batchSize: 2,
      now: () => now + 20_000,
      embed: async () => ({ vector: unitVector(0), source: "model" })
    });
    expect(pass2.upgraded).toBe(1);
    expect(pass2.hasMore).toBe(false);
  });

  test("does not resurrect an embedding if its frame is pruned while embedding is in flight", async () => {
    const now = Date.now();
    const frameId = await db.frames.add({
      url: "https://example.test/pruned",
      title: "Soon to be pruned",
      summary: "Temporary content",
      timestamp: now
    });
    const embId = await db.embeddings.add({
      frameId,
      vector: unitFloat32(7),
      dimension: DIM,
      createdAt: now,
      source: "fallback"
    });

    const result = await reembedStaleFallbackRows({
      now: () => now + 5_000,
      embed: async () => {
        // Simulate concurrent retention prune deleting the frame + embedding
        await db.frames.delete(frameId);
        await db.embeddings.delete(embId);
        return { vector: unitVector(0), source: "model" };
      }
    });

    expect(result.upgraded).toBe(0);
    expect(result.skippedOrphaned).toBe(1);
    expect(await db.embeddings.get(embId)).toBeUndefined();
  });

  test("clamps upgraded embedding createdAt to frame.timestamp when row.createdAt is newer", async () => {
    const captureTime = 1_750_000_000_000;
    const backfillTime = captureTime + 3 * 24 * 60 * 60 * 1000;
    const frameId = await db.frames.add({
      url: "https://example.test/clamped",
      title: "Earlier capture",
      summary: "Captured 3 days ago",
      timestamp: captureTime
    });
    const embId = await db.embeddings.add({
      frameId,
      vector: unitFloat32(4),
      dimension: DIM,
      createdAt: captureTime + 60_000, // newer than frame.timestamp
      source: "fallback"
    });

    const result = await reembedStaleFallbackRows({
      now: () => backfillTime,
      embed: async () => ({ vector: unitVector(0), source: "model" })
    });

    expect(result.upgraded).toBe(1);
    const updated = await db.embeddings.get(embId);
    expect(updated?.source).toBe("model");
    expect(updated?.createdAt).toBe(captureTime);
  });

  test("ignores page_text from a different visit when parsedAt !== frame.timestamp", async () => {
    const oldVisitTs = 1_750_000_000_000;
    const newerVisitTs = oldVisitTs + 60_000;

    const oldFrameId = await db.frames.add({
      url: "https://example.test/changing-page",
      title: "Original headline",
      summary: "Original visit summary",
      timestamp: oldVisitTs
    });
    await db.embeddings.add({
      frameId: oldFrameId,
      vector: unitFloat32(12),
      dimension: DIM,
      createdAt: oldVisitTs,
      source: "fallback"
    });

    // Later visit to the same URL overwrote the single page_text row with unrelated content.
    await db.page_text.put({
      url: "https://example.test/changing-page",
      title: "Completely different newer page",
      excerpt: "Newer excerpt that did not exist on the first visit",
      textContent: "Unrelated later article body",
      length: 28,
      parsedAt: newerVisitTs
    });

    const embeddedTexts: string[] = [];
    const result = await reembedStaleFallbackRows({
      now: () => newerVisitTs + 10_000,
      embed: async (text) => {
        embeddedTexts.push(text);
        return { vector: unitVector(0), source: "model" };
      }
    });

    expect(result.upgraded).toBe(1);
    expect(embeddedTexts).toEqual(["Original headline Original visit summary"]);
  });

  test("skips frames whose only text is the 'Untitled Page' placeholder as skippedNoText", async () => {
    const now = 1_750_000_000_000;
    const frameId = await db.frames.add({
      url: "https://example.test/blank",
      title: "Untitled Page",
      summary: "Untitled Page",
      timestamp: now
    });
    const embId = await db.embeddings.add({
      frameId,
      vector: unitFloat32(9),
      dimension: DIM,
      createdAt: now,
      source: "fallback"
    });

    let embedCalls = 0;
    const result = await reembedStaleFallbackRows({
      now: () => now + 5_000,
      embed: async () => {
        embedCalls += 1;
        return { vector: unitVector(0), source: "model" };
      }
    });

    expect(embedCalls).toBe(0);
    expect(result.upgraded).toBe(0);
    expect(result.skippedNoText).toBe(1);
    expect((await db.embeddings.get(embId))?.source).toBe("fallback");
  });
});

describe("embedding-backfill: scheduler lifecycle", () => {
  beforeEach(async () => {
    await clearTables();
  });

  test("tracks clean-scan state, enforces cooldown on abort, and resumes when marked dirty or healthy", async () => {
    let clock = 1_750_000_000_000;
    let embedCalls = 0;
    let beforeRunCalls = 0;
    let healthy = false;

    const scheduler = createStaleEmbeddingBackfillScheduler({
      now: () => clock,
      cooldownMs: 60_000,
      continueDelayMs: 10,
      yieldMs: 0,
      beforeRun: async () => {
        beforeRunCalls += 1;
        return true;
      },
      embed: async () => {
        embedCalls += 1;
        if (!healthy) {
          return { vector: unitVector(0), source: "fallback" };
        }
        return { vector: unitVector(0), source: "model" };
      }
    });

    // Empty DB: scans once, marks knownClean, and never invokes embedder.
    expect(scheduler.isKnownClean()).toBe(false);
    expect(await scheduler.runNow()).toBeNull();
    expect(embedCalls).toBe(0);
    expect(beforeRunCalls).toBe(1);
    expect(scheduler.isKnownClean()).toBe(true);

    // Steady-state live calls do not re-scan Dexie while knownClean.
    expect(await scheduler.runNow()).toBeNull();
    expect(beforeRunCalls).toBe(1);

    // Seed one fallback row and mark dirty (matching service-worker fallback persistence).
    const frameId = await db.frames.add({
      url: "https://example.test/retry",
      title: "Retry candidate",
      summary: "Waiting for model",
      timestamp: clock
    });
    const embId = await db.embeddings.add({
      frameId,
      vector: unitFloat32(3),
      dimension: DIM,
      createdAt: clock,
      source: "fallback"
    });
    scheduler.markDirty();
    expect(scheduler.isKnownClean()).toBe(false);

    // First run aborts -> enters cooldown and remains dirty.
    const aborted = await scheduler.runNow();
    expect(aborted?.aborted).toBe(true);
    expect(embedCalls).toBe(1);
    expect(scheduler.isKnownClean()).toBe(false);

    // Immediate retry within cooldown is suppressed (no tight loop).
    clock += 5_000;
    expect(await scheduler.runNow()).toBeNull();
    expect(embedCalls).toBe(1);

    // Once embedder succeeds on a live request, notifyEmbedderHealthy() clears cooldown.
    healthy = true;
    scheduler.notifyEmbedderHealthy();
    const recovered = await scheduler.runNow();
    expect(recovered?.aborted).toBe(false);
    expect(recovered?.upgraded).toBe(1);
    expect(scheduler.isKnownClean()).toBe(true);
    expect((await db.embeddings.get(embId))?.source).toBe("model");

    // Subsequent steady-state runNow skips Dexie completely.
    const callsAfterClean = beforeRunCalls;
    expect(await scheduler.runNow()).toBeNull();
    expect(beforeRunCalls).toBe(callsAfterClean);

    scheduler.stop();
  });

  test("does not mark knownClean when markDirty() is called while a backfill pass is in flight", async () => {
    const baseTime = 1_750_000_000_000;
    const frame1Id = await db.frames.add({
      url: "https://example.test/first",
      title: "First page",
      summary: "First summary",
      timestamp: baseTime
    });
    const emb1Id = await db.embeddings.add({
      frameId: frame1Id,
      vector: unitFloat32(1),
      dimension: DIM,
      createdAt: baseTime,
      source: "fallback"
    });

    let emb2Id: number | undefined;
    let calls = 0;
    const scheduler = createStaleEmbeddingBackfillScheduler({
      now: () => baseTime + 10_000,
      continueDelayMs: 60_000,
      yieldMs: 0,
      embed: async (text) => {
        calls += 1;
        if (calls === 1) {
          // Simulate a concurrent capture writing a new fallback row mid-pass.
          const frame2Id = await db.frames.add({
            url: "https://example.test/second",
            title: "Second page",
            summary: "Second summary",
            timestamp: baseTime + 5_000
          });
          emb2Id = await db.embeddings.add({
            frameId: frame2Id,
            vector: unitFloat32(2),
            dimension: DIM,
            createdAt: baseTime + 5_000,
            source: "fallback"
          });
          scheduler.markDirty();
        }
        return { vector: unitVector(text.includes("First") ? 0 : 1), source: "model" };
      }
    });

    const pass1 = await scheduler.runNow();
    expect(pass1?.upgraded).toBe(1);
    expect((await db.embeddings.get(emb1Id))?.source).toBe("model");
    // Must stay dirty because a new fallback row arrived while pass 1 was running.
    expect(scheduler.isKnownClean()).toBe(false);

    // Next pass immediately picks up the row written during pass 1 and then marks clean.
    const pass2 = await scheduler.runNow();
    expect(pass2?.upgraded).toBe(1);
    expect((await db.embeddings.get(emb2Id!))?.source).toBe("model");
    expect(scheduler.isKnownClean()).toBe(true);

    scheduler.stop();
  });
});
