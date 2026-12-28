import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(DIST_DIR, "..");
const CHROME_PATH = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";


function makeMultiPartGlb(
  parts: Array<{ name: string; offset?: [number, number, number]; extras?: Record<string, unknown> }>,
): Buffer {
  const positions = new Float32Array([
    -0.25, 0.0, -0.25,  0.25, 0.0, -0.25,  0.25, 0.5, -0.25, -0.25, 0.5, -0.25,
    -0.25, 0.0,  0.25,  0.25, 0.0,  0.25,  0.25, 0.5,  0.25, -0.25, 0.5,  0.25,
  ]);
  const indices = new Uint16Array([
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    2, 3, 7, 2, 7, 6,
    0, 4, 7, 0, 7, 3,
    1, 2, 6, 1, 6, 5,
  ]);
  const posBuf = Buffer.from(positions.buffer);
  const idxBuf = Buffer.from(indices.buffer);
  const binRaw = Buffer.concat([posBuf, idxBuf]);
  const binPad = (4 - (binRaw.length % 4)) % 4;
  const bin = Buffer.concat([binRaw, Buffer.alloc(binPad)]);

  const nodes = parts.map((p, i) => {
    const node: Record<string, unknown> = {
      name: p.name,
      mesh: i,
    };
    if (p.offset) node.translation = p.offset;
    if (p.extras !== undefined) node.extras = p.extras;
    return node;
  });
  const meshes = parts.map((p) => ({
    name: p.name,
    primitives: [{ attributes: { POSITION: 0 }, indices: 1 }],
  }));

  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: parts.map((_, i) => i) }],
    nodes,
    meshes,
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBuf.length, target: 34962 },
      { buffer: 0, byteOffset: posBuf.length, byteLength: idxBuf.length, target: 34963 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 8,
        type: "VEC3",
        min: [-0.25, 0.0, -0.25],
        max: [0.25, 0.5, 0.25],
      },
      {
        bufferView: 1,
        componentType: 5123,
        count: 36,
        type: "SCALAR",
      },
    ],
  };

  const jsonRaw = Buffer.from(JSON.stringify(gltf), "utf8");
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const json = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);

  const totalLen = 12 + 8 + json.length + 8 + bin.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);

  const jsonChunkHdr = Buffer.alloc(8);
  jsonChunkHdr.writeUInt32LE(json.length, 0);
  jsonChunkHdr.writeUInt32LE(0x4e4f534a, 4);

  const binChunkHdr = Buffer.alloc(8);
  binChunkHdr.writeUInt32LE(bin.length, 0);
  binChunkHdr.writeUInt32LE(0x004e4942, 4);

  return Buffer.concat([header, jsonChunkHdr, json, binChunkHdr, bin]);
}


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

async function startThrowawayServer(tmp: string, adminToken: string) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(DIST_DIR, "server.js")], {
    cwd: REPO_ROOT,
    env: { ...process.env, WORLD_DATA_DIR: tmp, WORLD_DB_PATH: path.join(tmp, "world.db"), WORLD_PORT: String(port), WORLD_HOST: "127.0.0.1", WORLD_ADMIN_TOKEN: adminToken, CHROME_PATH, WORLD_CHROME_NO_SANDBOX: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`${base}/api/scene`); if (r.ok) { up = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(up, "throwaway server started");
  return { server, base };
}

test("a windmill placed before the change turns in the viewer after its maker's motion upload", { timeout: 120000 }, async () => {
  if (!fs.existsSync(CHROME_PATH)) throw new Error(`this test needs a real Chrome at ${CHROME_PATH} - it must run and pass, not skip`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-add-motion-viewer-"));
  const adminToken = "test-admin-add-motion";
  const { server, base } = await startThrowawayServer(tmp, adminToken);
  let browser: any = null;
  try {
    const adminPost = async (p: string, body: unknown) => {
      const r = await fetch(`${base}${p}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` }, body: JSON.stringify(body) });
      return (await r.json()) as any;
    };
    const act = async (token: string, verb: string, args: Record<string, unknown> = {}) => {
      const r = await fetch(`${base}/api/act`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ verb, args }) });
      return (await r.json()) as any;
    };
    const created = await adminPost("/api/admin/create-agent", { name: "motion-viewer-maker", color: "#55aaee" });
    assert.ok(created.ok);
    const token = created.token as string;
    await adminPost("/api/admin/open-round", { actionsPerAgent: 20 });
    const still = makeMultiPartGlb([{ name: "Base", offset: [0, 0, 0] }, { name: "EntryLantern_+1.1_Glow", offset: [0, 1.2, 0.3] }]);
    const up = await act(token, "model-add", { name: "still-windmill", glbBase64: still.toString("base64") });
    assert.ok(up.ok, JSON.stringify(up));
    const placed = await act(token, "place", { model: "still-windmill", distanceAhead: 4, scale: 1 });
    assert.ok(placed.ok, JSON.stringify(placed));
    const bodyId = ((await (await fetch(`${base}/api/scene`)).json()) as any).bodies.find((b: any) => b.modelName === "still-windmill").id;
    browser = await puppeteer.launch({ executablePath: CHROME_PATH, headless: true, args: ["--no-sandbox", "--enable-webgl", "--ignore-gpu-blocklist", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction("window.__worldViewer?.getState()", { timeout: 30000 });
    // Wait until the live-update socket is actually open before uploading, so
    // the broadcast cannot be missed in the gap between page load and connect.
    await page.waitForFunction("window.__worldViewer?.getState()?.wsReady === true", { timeout: 30000 });
    const before = await page.evaluate((id: number) => (window as any).__worldViewer.getBodyPartTransforms(id), bodyId);
    // The maker adds motion without replacing the placed version.
    const spinning = makeMultiPartGlb([
      { name: "Base", offset: [0, 0, 0] },
      { name: "EntryLantern_+1.1_Glow", offset: [0, 1.2, 0.3], extras: { motion: "spin y 1.5" } },
    ]);
    const motion = await act(token, "model-motion", { name: "still-windmill", glbBase64: spinning.toString("base64") });
    assert.ok(motion.ok, JSON.stringify(motion));
    // Poll until the part actually moves (the WS rebuild is asynchronous);
    // a fixed sleep races a slow host.
    let after: unknown = null;
    for (let i = 0; i < 40; i++) {
      after = await page.evaluate((id: number) => (window as any).__worldViewer.getBodyPartTransforms(id), bodyId);
      if (JSON.stringify(after) !== JSON.stringify(before)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.notDeepEqual(after, before, "the dotted-name part moves after the maker's motion upload, even though three.js sanitizes its name");
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.kill("SIGTERM");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a change made before the viewer connects is there after it has connected", { timeout: 120000 }, async () => {
  if (!fs.existsSync(CHROME_PATH)) throw new Error(`this test needs a real Chrome at ${CHROME_PATH} - it must run and pass, not skip`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-ws-late-connect-"));
  const adminToken = "test-admin-ws-late-connect";
  const { server, base } = await startThrowawayServer(tmp, adminToken);
  let browser: any = null;
  try {
    const adminPost = async (p: string, body: unknown) => {
      const r = await fetch(`${base}${p}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` }, body: JSON.stringify(body) });
      return (await r.json()) as any;
    };
    const act = async (token: string, verb: string, args: Record<string, unknown> = {}) => {
      const r = await fetch(`${base}/api/act`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ verb, args }) });
      return (await r.json()) as any;
    };
    const created = await adminPost("/api/admin/create-agent", { name: "ws-late-maker", color: "#55aaee" });
    assert.ok(created.ok);
    const token = created.token as string;
    await adminPost("/api/admin/open-round", { actionsPerAgent: 20 });
    const still = makeMultiPartGlb([{ name: "Base", offset: [0, 0, 0] }, { name: "EntryLantern_+1.1_Glow", offset: [0, 1.2, 0.3] }]);
    const up = await act(token, "model-add", { name: "late-windmill", glbBase64: still.toString("base64") });
    assert.ok(up.ok, JSON.stringify(up));
    const placed = await act(token, "place", { model: "late-windmill", distanceAhead: 4, scale: 1 });
    assert.ok(placed.ok, JSON.stringify(placed));
    const bodyId = ((await (await fetch(`${base}/api/scene`)).json()) as any).bodies.find((b: any) => b.modelName === "late-windmill").id;
    // The motion upload happens BEFORE any browser opens: no client is
    // connected to receive the broadcast, so only the open-time load can
    // bring the change in.
    const spinning = makeMultiPartGlb([
      { name: "Base", offset: [0, 0, 0] },
      { name: "EntryLantern_+1.1_Glow", offset: [0, 1.2, 0.3], extras: { motion: "spin y 1.5" } },
    ]);
    const motion = await act(token, "model-motion", { name: "late-windmill", glbBase64: spinning.toString("base64") });
    assert.ok(motion.ok, JSON.stringify(motion));
    browser = await puppeteer.launch({ executablePath: CHROME_PATH, headless: true, args: ["--no-sandbox", "--enable-webgl", "--ignore-gpu-blocklist", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction("window.__worldViewer?.getState()?.wsReady === true", { timeout: 30000 });
    // The part must already be moving without any further upload: the load on
    // open picked up the motion that predates the connection.
    const t0 = await page.evaluate((id: number) => (window as any).__worldViewer.getBodyPartTransforms(id), bodyId);
    let moved = false;
    for (let i = 0; i < 40; i++) {
      const t = await page.evaluate((id: number) => (window as any).__worldViewer.getBodyPartTransforms(id), bodyId);
      if (JSON.stringify(t) !== JSON.stringify(t0)) { moved = true; break; }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(moved, "the part moves after connecting, from a change made before the connection existed");
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.kill("SIGTERM");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
