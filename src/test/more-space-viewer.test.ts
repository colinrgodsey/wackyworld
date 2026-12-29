import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import puppeteer from "puppeteer-core";

const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(DIST_DIR, "..");
const CHROME_PATH = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const p = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(p));
    });
    srv.on("error", reject);
  });
}

test("the viewer and a picture stay quick with 300 things in the world", { timeout: 240000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-300-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const adminToken = "test-admin-300";
  const env = {
    ...process.env,
    WORLD_DATA_DIR: tmp,
    WORLD_DB_PATH: path.join(tmp, "world.db"),
    WORLD_PORT: String(port),
    WORLD_CHROME_NO_SANDBOX: "1",
    WORLD_HOST: "127.0.0.1",
    WORLD_ADMIN_TOKEN: adminToken,
    CHROME_PATH,
  };
  const server = spawn(process.execPath, [path.join(DIST_DIR, "server.js")], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let browser: any = null;
  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(`${base}/api/scene`);
        if (r.ok) {
          up = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(up, "throwaway server started");

    const adminPost = async (p: string, body: unknown) => {
      const r = await fetch(`${base}${p}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify(body),
      });
      return (await r.json()) as any;
    };
    const created = await adminPost("/api/admin/create-agent", { name: "crowd-owner", color: "#55aaee" });
    assert.ok(created.ok, JSON.stringify(created));
    const token = created.token as string;
    const agentId = created.agent.id as number;
    const opened = await adminPost("/api/admin/open-round", { actionsPerRound: 30 });
    assert.ok(opened.ok, JSON.stringify(opened));

    // Put 300 things in the world (spread over the meadow by a golden-angle spiral) - the
    // busiest the island can ever be: six agents at 50 spots each.
    const db = new Database(path.join(tmp, "world.db"));
    try {
      const t = Date.now();
      const insert = db.prepare(
        `INSERT INTO bodies (kind, owner_agent_id, x, y, z, yaw, size_x, size_y, size_z, color, alive, created_at, updated_at)
         VALUES ('box', ?, ?, 0.5, ?, ?, 1, 1, 1, ?, 1, ?, ?)`,
      );
      const colors = ["#4477cc", "#cc7744", "#44cc88", "#cc4488", "#888844", "#8844cc"];
      for (let i = 0; i < 300; i++) {
        const angle = i * 2.399963;
        const r = Math.sqrt(i / 300) * 42;
        insert.run(agentId, Math.cos(angle) * r, Math.sin(angle) * r, angle, colors[i % colors.length], t, t);
      }
      assert.equal((db.prepare("SELECT COUNT(*) as c FROM bodies WHERE alive = 1 AND kind = 'box'").get() as any).c, 300);
    } finally {
      db.close();
    }

    // the scene the viewer and the picture build from: 300 things, delivered quickly
    const sceneStart = performance.now();
    const sceneRes = await fetch(`${base}/api/scene`);
    const scene = (await sceneRes.json()) as any;
    const sceneMs = performance.now() - sceneStart;
    assert.equal(scene.bodies.length, 300, "the scene has all 300 things");
    assert.ok(sceneMs < 5000, `the scene JSON (300 bodies) took ${Math.round(sceneMs)}ms`);

    // a picture with 300 things in the world (the same scene code the viewer uses)
    const picStart = performance.now();
    const picRes = await fetch(`${base}/api/picture`, { headers: { Authorization: `Bearer ${token}` } });
    const picMs = performance.now() - picStart;
    assert.equal(picRes.status, 200, `picture status: ${picRes.status}`);
    const png = Buffer.from(await picRes.arrayBuffer());
    assert.ok(png.length > 1000, "the picture is a real PNG");
    assert.equal(png[1], 0x50, "PNG signature");
    console.log(`picture with 300 things: ${Math.round(picMs)}ms, ${png.length} bytes`);

    // the viewer page itself, on a phone-sized screen and on a desktop one
    browser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: [
        "--no-sandbox",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-unsafe-swiftshader",
      ],
    });
    for (const viewport of [
      { name: "phone", width: 390, height: 844, isMobile: true },
      { name: "desktop", width: 1280, height: 800, isMobile: false },
    ]) {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e: any) => errors.push(String(e)));
      await page.setViewport({ width: viewport.width, height: viewport.height, isMobile: viewport.isMobile });
      const loadStart = performance.now();
      await page.goto(`${base}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForFunction("window.__worldViewer !== undefined", { timeout: 30000 });
      const readyMs = performance.now() - loadStart;
      // let it draw a handful of frames: it keeps animating, it must keep up
      const framesMs = await page.evaluate(
        () =>
          new Promise<number>((resolve) => {
            let n = 0;
            const t0 = performance.now();
            const step = () => {
              if (++n >= 10) resolve(performance.now() - t0);
              else requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
          }),
      );
      const state = await page.evaluate(() => (window as any).__worldViewer.getState());
      assert.ok(state && state.pos && Array.isArray(state.pos), "the viewer answers with its camera state");
      assert.equal(errors.length, 0, `the ${viewport.name} viewer had no page errors: ${errors.join(" | ")}`);
      console.log(`viewer ${viewport.name}: ready ${Math.round(readyMs)}ms, 10 frames ${Math.round(framesMs)}ms`);
      assert.ok(readyMs < 30000, `${viewport.name}: the viewer was ready in ${Math.round(readyMs)}ms`);
      assert.ok(framesMs < 20000, `${viewport.name}: 10 frames took ${Math.round(framesMs)}ms`);
      await page.close();
    }
  } finally {
    if (browser) await browser.close();
    if (server.exitCode == null) server.kill();
  }
});
