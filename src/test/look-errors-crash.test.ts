import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Its own throwaway server, its own free port, its own data folder and its own
// admin token - never the live world on 8478. The renderer is pointed at the
// throwaway server BEFORE it is imported, so it draws from that port. Always
// closes the current browser and stops the server, even when the test fails.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-crash-test-"));
const port = 8533;
process.env.WORLD_PORT = String(port);
process.env.WORLD_HOST = "127.0.0.1";
process.env.WORLD_DATA_DIR = tmp;
process.env.WORLD_DB_PATH = path.join(tmp, "world.db");
process.env.WORLD_ADMIN_TOKEN = "test-crash-admin-token";
// this host's Chrome has no working sandbox helper - the throwaway browser runs with
// --no-sandbox, which the server allows only when this setting is on
process.env.WORLD_CHROME_NO_SANDBOX = "1";
const render = await import("../render.js");

test("crashed Chrome comes back by itself in its own file", { timeout: 90000 }, async () => {
  const chrome = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
  if (!fs.existsSync(chrome)) throw new Error(`this test needs a real Chrome at ${chrome} - it must run and pass, not skip`);
  const { spawn } = await import("node:child_process");
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(process.cwd(), "dist", "server.js")], {
    cwd: process.cwd(),
    env: { ...process.env, WORLD_DATA_DIR: tmp, WORLD_DB_PATH: path.join(tmp, "world.db"), WORLD_PORT: String(port), WORLD_HOST: "127.0.0.1", WORLD_ADMIN_TOKEN: "test-crash-admin-token", CHROME_PATH: chrome, WORLD_CHROME_NO_SANDBOX: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(`${base}/api/scene`); if (r.ok) { up = true; break; } } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(up, "throwaway server started on its own port");
    const first = await render.renderPicture({ overview: true });
    assert.ok(fs.existsSync(first), "first picture rendered from the throwaway server");
    const own = render.currentBrowser();
    assert.ok(own, "the renderer reports its own browser");
    // End only the browser this test started - never pkill, never another process.
    await own.close();
    await new Promise((r) => setTimeout(r, 300));
    const second = await render.renderPicture({ overview: true });
    assert.ok(fs.existsSync(second), "picture after closing its own Chrome rendered again");
    assert.notEqual(render.currentBrowser(), own, "a new browser was launched");
  } finally {
    const current = render.currentBrowser();
    if (current) await current.close().catch(() => {});
    server.kill("SIGTERM");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
