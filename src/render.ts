import puppeteer, { type Browser } from "puppeteer-core";
import fs from "node:fs";
import path from "node:path";
import { CHROME_PATH, CHROME_NO_SANDBOX, HTTP_PORT, RENDERS_DIR, RENDER_WIDTH, RENDER_HEIGHT } from "./config.js";

let browserPromise: Promise<Browser> | null = null;
let liveBrowser: Browser | null = null;

// Pictures wait their turn: drawing several at once starves the browser and makes
// `look` fail. One render at a time, with a cap on the queue - a caller past the cap
// fails fast with a clear message instead of hanging.
const MAX_RENDER_QUEUE = 8;
let renderQueue: Promise<void> = Promise.resolve();
let renderQueued = 0;
async function withRenderSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (renderQueued >= MAX_RENDER_QUEUE) {
    throw new Error('picture render queue is full - try again in a moment');
  }
  renderQueued++;
  const run = renderQueue.then(fn);
  renderQueue = run.then(() => undefined, () => undefined);
  try {
    return await run;
  } finally {
    renderQueued--;
  }
}
function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    const launching = puppeteer.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: [
        // Chrome's own sandbox stays on unless the host turns it off for this browser
        // (WORLD_CHROME_NO_SANDBOX=1) - a container without a working sandbox helper
        // needs that; the pages it loads are loopback-only either way.
        ...(CHROME_NO_SANDBOX ? ["--no-sandbox"] : []),
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-unsafe-swiftshader",
      ],
    });
    // A crashed Chrome must come back by itself: forget a failed launch, and
    // forget a browser that has died, so the next picture starts a new one.
    browserPromise = launching.then(
      (browser) => {
        liveBrowser = browser;
        browser.on("disconnected", () => {
          if (liveBrowser === browser) {
            liveBrowser = null;
            browserPromise = null;
          }
        });
        return browser;
      },
      (err) => {
        browserPromise = null;
        console.error("picture renderer: the browser could not be started", err);
        const hint = CHROME_NO_SANDBOX
          ? ""
          : " - if Chrome can't start without --no-sandbox here (a container, or a host without a working sandbox helper), set WORLD_CHROME_NO_SANDBOX=1";
        throw new Error(`picture renderer is unavailable - the browser could not be started${hint}`);
      },
    );
  }
  return browserPromise;
}

export interface RenderOptions {
  eyeAgentId?: number;
  overview?: boolean;
  width?: number;
  height?: number;
  // Degrees: positive looks up, negative looks down. Only used for the eye view.
  pitchDegrees?: number;
}

/** Renders one PNG from the live web page's own scene code and writes it to disk. */
export async function renderPicture(opts: RenderOptions): Promise<string> {
  return withRenderSlot(() => renderPictureNow(opts));
}

/** The browser this process is currently using, so a test can end exactly its own
 * Chrome (never any other process) and prove the next picture relaunches. */
export function currentBrowser(): Browser | null {
  return liveBrowser;
}

export interface DesignRenderOptions {
  /** Query string for /design-render.html (e.g. "mode=single&name=pond-lantern") */
  query: string;
  /** Target cache PNG path on disk. Reused immediately if already present. */
  cachePath: string;
}

/** Renders a design sheet (single design or --for-sale contact sheet) through the exact
 * same serialized browser queue as world pictures, caching the resulting PNG on disk so
 * asking twice doesn't draw twice. */
export async function renderDesignPicture(
  opts: DesignRenderOptions,
): Promise<{ imagePath: string; cacheHit: boolean }> {
  if (fs.existsSync(opts.cachePath)) {
    return { imagePath: opts.cachePath, cacheHit: true };
  }
  return withRenderSlot(async () => {
    // Re-check inside the slot so concurrent callers for the same design share one render.
    if (fs.existsSync(opts.cachePath)) {
      return { imagePath: opts.cachePath, cacheHit: true };
    }
    const browser = await getBrowser();
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 1024 });
    page.on("console", (m) => console.error("[design render console]", m.text()));
    page.on("pageerror", (e) => console.error("[design render error]", e));
    try {
      await page.goto(`http://127.0.0.1:${HTTP_PORT}/design-render.html?${opts.query}`, {
        waitUntil: "domcontentloaded",
        timeout: 20000,
      });
      await page.waitForFunction("window.__rendered === true", { timeout: 25000 });
      const sheet = await page.$("#sheet");
      if (!sheet) throw new Error("design sheet canvas missing");
      const buf = (await sheet.screenshot({ type: "png" })) as Buffer;

      fs.mkdirSync(path.dirname(opts.cachePath), { recursive: true });
      const tmpPath = `${opts.cachePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, buf);
      fs.renameSync(tmpPath, opts.cachePath);
      return { imagePath: opts.cachePath, cacheHit: false };
    } finally {
      await page.close().catch(() => {});
    }
  });
}

export const LOOK_PICTURE_BUDGET_MS = 3000;

/** Await a picture for at most `budgetMs` without cancelling it: resolves with
 * the path when it lands in time, or null when the budget runs out - the render
 * keeps going and `onDone` fires with its path (or its error) when it lands. */
export async function renderPictureWithin(
  opts: RenderOptions,
  budgetMs: number,
  onDone: (imagePath: string | null, error: Error | null) => void,
): Promise<string | null> {
  const work = renderPicture(opts);
  const settled: Promise<{ imagePath: string | null; error: Error | null }> = work.then(
    (imagePath) => ({ imagePath, error: null as Error | null }),
    (err) => ({ imagePath: null, error: err instanceof Error ? err : new Error(String(err)) }),
  );
  const timedOut = new Promise<{ imagePath: null; error: null }>((resolve) =>
    setTimeout(() => resolve({ imagePath: null, error: null }), budgetMs),
  );
  const first = await Promise.race([settled, timedOut]);
  if (first.imagePath || first.error) {
    onDone(first.imagePath, first.error);
    return first.imagePath;
  }
  settled.then((result) => onDone(result.imagePath, result.error));
  return null;
}

async function renderPictureNow(opts: RenderOptions): Promise<string> {
  const browser = await getBrowser();
  const page = await browser.newPage();
  const width = opts.width ?? RENDER_WIDTH;
  const height = opts.height ?? RENDER_HEIGHT;
  await page.setViewport({ width, height });
  page.on("console", (m) => console.error("[render page console]", m.text()));
  page.on("pageerror", (e) => console.error("[render page error]", e));
  try {
    const pitch = opts.pitchDegrees ?? 0;
    const qs = new URLSearchParams({ w: String(width), h: String(height) });
    if (opts.eyeAgentId != null) qs.set("eye", String(opts.eyeAgentId));
    if (pitch) qs.set("pitch", String(pitch));
    await page.goto(`http://127.0.0.1:${HTTP_PORT}/render.html?${qs.toString()}`, {
      waitUntil: "domcontentloaded",
      timeout: 15000,
    });
    await page.waitForFunction("window.__rendered === true", { timeout: 10000 });
    const buf = (await page.screenshot({ type: "png" })) as Buffer;

    fs.mkdirSync(RENDERS_DIR, { recursive: true });
    const name = `${opts.eyeAgentId != null ? `eye-${opts.eyeAgentId}` : "overview"}${pitch ? `-pitch${pitch}` : ""}-${Date.now()}.png`;
    const outPath = path.join(RENDERS_DIR, name);
    fs.writeFileSync(outPath, buf);
    return outPath;
  } finally {
    await page.close();
  }
}

export async function closeBrowser(): Promise<void> {
  if (browserPromise) {
    const b = await browserPromise;
    await b.close();
    browserPromise = null;
  }
}
