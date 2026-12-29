import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(DIST_DIR, "..");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function startServer() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-shutdown-"));
  const port = await freePort();
  const adminToken = "test-shutdown-admin";
  const server = spawn(process.execPath, [path.join(DIST_DIR, "server.js")], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      WORLD_DATA_DIR: tmp,
      WORLD_DB_PATH: path.join(tmp, "world.db"),
      WORLD_PORT: String(port),
      WORLD_HOST: "127.0.0.1",
      WORLD_ADMIN_TOKEN: adminToken,
      CHROME_PATH: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
      WORLD_CHROME_NO_SANDBOX: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 80 && !up; i++) {
    try {
      if ((await fetch(`${base}/api/scene`)).ok) up = true;
    } catch {}
    if (!up) await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(up, "throwaway server started");
  return { server, base, port, tmp, adminToken };
}

function chromePids(): Set<number> {
  const out = execFileSync("ps", ["-eo", "pid,args"], { encoding: "utf8" });
  const pids = new Set<number>();
  for (const line of out.split("\n")) {
    if (!line.includes("puppeteer_dev_chrome_profile")) continue;
    const m = line.trim().match(/^(\d+)/);
    if (m) pids.add(Number(m[1]));
  }
  return pids;
}

// A process that has exited but not yet been reaped still answers kill(pid, 0); read its
// state from /proc so a zombie counts as gone.
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z";
  } catch {
    return false;
  }
}

test("stopping the world exits within 5 seconds even with a viewer connected and a request left half open", async () => {
  const { server, port, tmp } = await startServer();
  try {
    // a viewer's live connection, left open
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", (err) => reject(err));
    });
    const wsClosed = new Promise<void>((resolve) => ws.once("close", () => resolve()));

    // a request that sent its headers and never finished its body
    const sock = net.connect(port, "127.0.0.1");
    await new Promise<void>((resolve) => sock.once("connect", () => resolve()));
    sock.write(
      "POST /api/act HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{\"verb\":",
    );
    await new Promise((r) => setTimeout(r, 150));

    const started = Date.now();
    server.kill("SIGTERM");
    const code = await new Promise<number | null>((resolve) => server.once("exit", (c) => resolve(c)));
    const took = Date.now() - started;
    assert.ok(took < 5000, `stopping took ${took}ms - it must exit within 5 seconds`);
    assert.equal(code, 0, `exit code ${code}`);
    await Promise.race([
      wsClosed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("the live connection was never closed")), 1000)),
    ]);
    sock.destroy();
  } finally {
    if (server.exitCode == null) server.kill("SIGKILL");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stopping the world ends the Chrome it started", { timeout: 120000 }, async () => {
  const chrome = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
  if (!fs.existsSync(chrome)) throw new Error(`this test needs a real Chrome at ${chrome} - it must run and pass, not skip`);
  const { server, base, tmp, adminToken } = await startServer();
  try {
    const adminPost = async (endpoint: string, body: unknown) => {
      const r = await fetch(`${base}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify(body),
      });
      return (await r.json()) as any;
    };
    const created = await adminPost("/api/admin/create-agent", { name: "shutdown-viewer", color: "#55aaee" });
    assert.ok(created.ok, JSON.stringify(created));
    await adminPost("/api/admin/open-round", { actionsPerAgent: 10 });

    const before = chromePids();
    const picture = await fetch(`${base}/api/picture`, { headers: { Authorization: `Bearer ${created.token}` } });
    assert.equal(picture.status, 200, `picture rendered (${picture.status})`);
    assert.equal(picture.headers.get("content-type"), "image/png");
    await picture.arrayBuffer();
    const ours = [...chromePids()].filter((pid) => !before.has(pid));
    assert.ok(ours.length > 0, "the picture came from a Chrome the server started");
    assert.ok(ours.some(alive), "that Chrome is running while the world is up");

    server.kill("SIGTERM");
    const code = await new Promise<number | null>((resolve) => server.once("exit", (c) => resolve(c)));
    assert.equal(code, 0, `exit code ${code}`);
    // give the browser a moment to finish dying after the server exited
    for (let i = 0; i < 40 && ours.some(alive); i++) await new Promise((r) => setTimeout(r, 100));
    const still = ours.filter(alive);
    assert.deepEqual(still, [], "no Chrome from this server is left running");
  } finally {
    if (server.exitCode == null) server.kill("SIGKILL");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
