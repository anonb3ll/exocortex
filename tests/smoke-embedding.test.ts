/**
 * B*: a real MiniLM embedding comes out of the offscreen document.
 *
 * The other browser tests resolve every hostname to 127.0.0.1, so none of them
 * loads the model, and a broken runtime looked identical to a working one: the
 * hash fallback has the same shape. This test needs huggingface.co, so it takes
 * both opt-ins: EXOCORTEX_BROWSER_TESTS=1 EXOCORTEX_EMBEDDER_TESTS=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "path";
import puppeteer, { type Browser } from "puppeteer";
import { BROWSER_TESTS_ENABLED, extensionLaunchOptions } from "./fixtures/browser-launch";
import { BROWSER_SETUP_TIMEOUT_MS } from "./fixtures/wait-for";

const ENABLED = BROWSER_TESTS_ENABLED && Boolean(process.env.EXOCORTEX_EMBEDDER_TESTS);
const MODEL_TIMEOUT_MS = 90_000;

describe("B*: offscreen MiniLM embedding", () => {
  let browser: Browser;

  beforeAll(async () => {
    if (!ENABLED) return;
    const options = extensionLaunchOptions(path.resolve(import.meta.dir, "../dist"));
    browser = await puppeteer.launch({
      ...options,
      args: options.args.filter((arg) => !arg.startsWith("--host-resolver-rules")),
    });
  }, BROWSER_SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
  }, BROWSER_SETUP_TIMEOUT_MS);

  test.skipIf(!ENABLED)("returns a model vector, not the hash fallback", async () => {
    const worker = await browser.waitForTarget((t) => t.type() === "service_worker");
    const page = await browser.newPage();
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/src/sidepanel/sidepanel.html`);

    const response = await page.evaluate(async () => {
      const r: any = await chrome.runtime.sendMessage({
        type: "REQUEST_VECTOR_EMBEDDING",
        payload: { text: "A synthetic sentence about growing tomatoes." },
      });
      return { source: r.source, dimension: r.vector?.length };
    });

    expect(response).toEqual({ source: "model", dimension: 384 });
  }, MODEL_TIMEOUT_MS);
});
