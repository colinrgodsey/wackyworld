import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import net from "node:net";
import zlib from "node:zlib";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-daynight-test-"));

const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const {
  addModel,
  listModels,
  backfillExistingModelLights,
  ModelError,
} = await import("../models.js");
const { bodyToSceneView, allAgentsById } = await import("../scene-view.js");
const { reconstructAt, getMeta } = await import("../replay-read.js");
const {
  DAYTIME_WORLD_TIME,
  timeOfDayLabel,
  nextRoundWorldTime,
  parseWorldTime,
} = await import("../world-time.js");
const { MAX_REAL_LIGHTS, REPO_ROOT } = await import("../config.js");

await initPhysics();

/** Builds a minimal valid GLB containing one small cube mesh (~0.8m) so model uploads
 * pass validateGlb without needing external fixtures. */
function makeMinimalCubeGlb(meshName = "LanternBody"): Buffer {
  const positions = new Float32Array([
    -0.4, 0.0, -0.4,  0.4, 0.0, -0.4,  0.4, 0.8, -0.4, -0.4, 0.8, -0.4,
    -0.4, 0.0,  0.4,  0.4, 0.0,  0.4,  0.4, 0.8,  0.4, -0.4, 0.8,  0.4,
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

  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: meshName, mesh: 0 }],
    meshes: [{
      name: meshName,
      primitives: [{ attributes: { POSITION: 0 }, indices: 1 }],
    }],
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
        min: [-0.4, 0.0, -0.4],
        max: [0.4, 0.8, 0.4],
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

/** Tiny pure-Node PNG decoder (8-bit RGB/RGBA non-interlaced) for verifying real render pixels. */
function decodePngRgba(buf: Buffer): { width: number; height: number; rgba: Uint8Array } {
  assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "valid PNG signature");
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idatParts: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === "IDAT") {
      idatParts.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 4;
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const stride = width * bpp;
  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowOff = y * stride;
    const srcOff = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? recon[rowOff + x - bpp] : 0;
      const b = y > 0 ? recon[rowOff - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[rowOff - stride + x - bpp] : 0;
      const v = raw[srcOff + x];
      let out = v;
      if (filter === 1) out = (v + a) & 0xff;
      else if (filter === 2) out = (v + b) & 0xff;
      else if (filter === 3) out = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        out = (v + pr) & 0xff;
      }
      recon[rowOff + x] = out;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = recon[i * bpp];
    rgba[i * 4 + 1] = recon[i * bpp + 1];
    rgba[i * 4 + 2] = recon[i * bpp + 2];
    rgba[i * 4 + 3] = bpp === 4 ? recon[i * bpp + 3] : 255;
  }
  return { width, height, rgba };
}

function regionStats(img: { width: number; height: number; rgba: Uint8Array }, x0: number, y0: number, x1: number, y1: number) {
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let lSum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * img.width + x) * 4;
      const r = img.rgba[idx];
      const g = img.rgba[idx + 1];
      const b = img.rgba[idx + 2];
      rSum += r;
      gSum += g;
      bSum += b;
      lSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
      count++;
    }
  }
  return {
    r: rSum / count,
    g: gSum / count,
    b: bSum / count,
    luma: lSum / count,
    warmth: (rSum - bSum) / count,
  };
}

test("world time advances once per round (4 rounds = 1 day) and look reports the time of day", () => {
  assert.equal(nextRoundWorldTime(null, false), 0.5);
  assert.equal(nextRoundWorldTime(0.5, true), 0.75);
  assert.equal(nextRoundWorldTime(0.75, true), 0.0);
  assert.equal(nextRoundWorldTime(0.0, true), 0.25);
  assert.equal(nextRoundWorldTime(0.25, true), 0.5);
  // Legacy NULL world_time on previous round is treated as daytime (0.5) -> advances to evening (0.75)
  assert.equal(nextRoundWorldTime(null, true), 0.75);
  assert.equal(parseWorldTime("night"), 0);
  assert.equal(parseWorldTime("evening"), 0.75);
  assert.equal(parseWorldTime("morning"), 0.25);
  assert.equal(parseWorldTime("daytime"), 0.5);
  assert.equal(parseWorldTime("bogus"), null);

  const { agent: a1 } = createAgent({ name: "dn-a1" });
  const { agent: a2 } = createAgent({ name: "dn-a2" });

  // Round 1 -> daytime (0.5)
  ws.openRound(10);
  assert.equal(ws.currentWorldTime(), 0.5);
  assert.equal(timeOfDayLabel(ws.currentWorldTime()), "daytime");
  const b1 = ws.ensureBodyRecorded(a1);
  const b2 = ws.ensureBodyRecorded(a2);
  assert.ok(ws.lookMessage(b1).includes("daytime"), `expected daytime in look: ${ws.lookMessage(b1)}`);
  assert.ok(ws.lookMessage(b2).includes("daytime"), "every agent in a round sees the same time of day");

  // Round 2 -> evening (0.75)
  ws.openRound(10);
  assert.equal(ws.currentWorldTime(), 0.75);
  assert.ok(ws.lookMessage(b1).includes("evening"));
  ws.doTurn(a1, 10);
  const eveningStep = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number }).m;

  // Round 3 -> night (0.0)
  ws.openRound(10);
  assert.equal(ws.currentWorldTime(), 0.0);
  assert.ok(ws.lookMessage(b1).includes("night"));
  ws.doTurn(a1, 10);
  const nightStep = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number }).m;

  // Round 4 -> morning (0.25)
  ws.openRound(10);
  assert.equal(ws.currentWorldTime(), 0.25);
  assert.ok(ws.lookMessage(b1).includes("morning"));
  ws.doTurn(a1, 10);
  const morningStep = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number }).m;

  // Round 5 -> wraps back to daytime (0.5)
  ws.openRound(10);
  assert.equal(ws.currentWorldTime(), 0.5);
  assert.ok(ws.lookMessage(b1).includes("daytime"));

  // Replay reproduces the exact sky of each recorded step
  assert.equal(reconstructAt(eveningStep).worldTime, 0.75);
  assert.equal(reconstructAt(eveningStep).timeOfDay, "evening");
  assert.equal(reconstructAt(nightStep).worldTime, 0.0);
  assert.equal(reconstructAt(nightStep).timeOfDay, "night");
  assert.equal(reconstructAt(morningStep).worldTime, 0.25);
  assert.equal(reconstructAt(morningStep).timeOfDay, "morning");

  // Old recordings (world_time IS NULL) replay as daytime (0.5)
  db.prepare("UPDATE action_log SET world_time = NULL WHERE id = ?").run(nightStep);
  const legacy = reconstructAt(nightStep);
  assert.equal(legacy.worldTime, DAYTIME_WORLD_TIME);
  assert.equal(legacy.timeOfDay, "daytime");

  const meta = getMeta();
  assert.ok(meta.rounds.length >= 5);
  assert.equal(meta.rounds[0].timeOfDay, "daytime");
  assert.equal(meta.rounds[1].timeOfDay, "evening");
  assert.equal(meta.rounds[2].timeOfDay, "night");
  assert.equal(meta.rounds[3].timeOfDay, "morning");
});

test("model lights validate, version cleanly, expose on SceneBodyView, and backfill existing lanterns/campfires/beacon", () => {
  const { agent } = createAgent({ name: "dn-maker" });
  const glb = makeMinimalCubeGlb();

  // Bad light specs are refused before writing anything
  assert.throws(() => addModel(agent, "bad-color", glb, { color: "orange" }), ModelError);
  assert.throws(() => addModel(agent, "bad-strength", glb, { color: "#ffaa44", strength: 0 }), ModelError);
  assert.throws(() => addModel(agent, "bad-strength2", glb, { color: "#ffaa44", strength: 99 }), ModelError);
  assert.throws(() => addModel(agent, "bad-reach", glb, { color: "#ffaa44", reach: -2 }), ModelError);
  assert.throws(() => addModel(agent, "bad-reach2", glb, { color: "#ffaa44", reach: 50 }), ModelError);
  assert.equal(listModels().some((m) => m.name.startsWith("bad-")), false);

  // Version 1 with warm light, placed in world
  const v1 = addModel(agent, "brass-lamp", glb, { color: "#FA4", strength: 2.2, reach: 14 });
  assert.deepEqual(v1.light, { color: "#ffaa44", strength: 2.2, reach: 14 });

  ws.openRound(10, 0.0);
  ws.doPlaceModel(agent, "brass-lamp", 1, 0, 2);
  const placedV1 = ws.aliveBodies().find((b) => b.model_version_id === v1.version.id)!;
  const viewV1 = bodyToSceneView(placedV1, allAgentsById());
  assert.deepEqual(viewV1.light, { color: "#ffaa44", strength: 2.2, reach: 14 });

  // Version 2 without light does NOT alter already-placed v1 body, and clears light for new placements
  const v2 = addModel(agent, "brass-lamp", glb);
  assert.equal(v2.light, null);
  assert.deepEqual(bodyToSceneView(placedV1, allAgentsById()).light, { color: "#ffaa44", strength: 2.2, reach: 14 });
  assert.equal(listModels().find((m) => m.name === "brass-lamp")?.light, null);

  // Backfill existing lanterns, campfires, bonfires, and beacon (leaving plain models unlit)
  addModel(agent, "pond-lantern", glb);
  addModel(agent, "campfire-glow", glb);
  addModel(agent, "beach-bonfire", glb);
  addModel(agent, "island-beacon", glb);
  addModel(agent, "plain-bench", glb);

  const updated = backfillExistingModelLights(true);
  assert.equal(updated, 4);
  const catalog = new Map(listModels().map((m) => [m.name, m.light]));
  assert.equal(catalog.get("pond-lantern")?.color, "#ffba66");
  assert.equal(catalog.get("campfire-glow")?.color, "#ff7e38");
  assert.equal(catalog.get("beach-bonfire")?.color, "#ff7830");
  assert.equal(catalog.get("island-beacon")?.color, "#ffe082");
  assert.equal(catalog.get("plain-bench"), null);
});

async function freePort(): Promise<number> {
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

test("real Chrome renders: readable night, lantern visibly lights nearby box, real-light cap enforced, and replay preserves daytime vs night", { timeout: 90000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-dn-live-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const adminToken = "test-admin-daynight-only";

  const server = spawn(process.execPath, [path.join(REPO_ROOT, "dist", "server.js")], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      WORLD_DATA_DIR: tmp,
      WORLD_DB_PATH: path.join(tmp, "world.db"),
      WORLD_PORT: String(port),
      WORLD_CHROME_NO_SANDBOX: "1",
      WORLD_HOST: "127.0.0.1",
      WORLD_ADMIN_TOKEN: adminToken,
      CHROME_PATH: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    // Wait for server
    let up = false;
    for (let i = 0; i < 60; i++) {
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
      return r.json() as Promise<any>;
    };

    const created = await adminPost("/api/admin/create-agent", { name: "scout", color: "#55aaee" });
    assert.ok(created.ok);
    const token = created.token as string;
    const tokenFile = path.join(tmp, ".token");
    fs.writeFileSync(tokenFile, token);

    const act = async (verb: string, args: Record<string, unknown> = {}) => {
      const r = await fetch(`${base}/api/act`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ verb, args }),
      });
      const j = (await r.json()) as any;
      assert.ok(r.ok && j.ok, `${verb} failed: ${JSON.stringify(j)}`);
      return j;
    };

    // Round 1 (daytime): spawn, place a neutral light-grey box straight ahead, take daytime picture
    const r1 = await adminPost("/api/admin/open-round", { actionsPerAgent: 25 });
    assert.equal(r1.timeOfDay, "daytime");
    await act("place", { shapeKind: "box", sizeX: 2.0, sizeY: 2.0, sizeZ: 2.0, color: "#dddddd", distanceAhead: 4.5 });
    const dayLook = await act("look");
    assert.ok(dayLook.message.includes("daytime"), `day look should mention daytime: ${dayLook.message}`);
    const dayPng = Buffer.from(
      await (await fetch(`${base}/api/picture`, { headers: { Authorization: `Bearer ${token}` } })).arrayBuffer(),
    );

    // Upload lantern via real CLI bin/world.mjs with light flags
    const glbPath = path.join(tmp, "test-lantern.glb");
    fs.writeFileSync(glbPath, makeMinimalCubeGlb("LanternGlass"));
    const addOut = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "bin", "world.mjs"),
        "model",
        "add",
        "test-lantern",
        "--light-color",
        "#ffaa33",
        "--light-strength",
        "2.6",
        "--light-reach",
        "14",
        "--token-file",
        tokenFile,
      ],
      {
        input: fs.readFileSync(glbPath),
        env: { ...process.env, WORLD_URL: base },
        encoding: "utf8",
      },
    );
    assert.ok(addOut.includes("light: #ffaa33 (strength 2.6, reach 14m)"), `CLI should print light spec: ${addOut}`);

    // Open Round 2 (evening), then Round 3 (night)
    const r2 = await adminPost("/api/admin/open-round", { actionsPerAgent: 25 });
    assert.equal(r2.timeOfDay, "evening");
    const r3 = await adminPost("/api/admin/open-round", { actionsPerAgent: 25 });
    assert.equal(r3.timeOfDay, "night");

    // Take unlit night picture looking at the exact same neutral grey box
    const nightUnlitLook = await act("look");
    assert.ok(nightUnlitLook.message.includes("night"), `night look should mention night: ${nightUnlitLook.message}`);
    const nightUnlitPng = Buffer.from(
      await (await fetch(`${base}/api/picture`, { headers: { Authorization: `Bearer ${token}` } })).arrayBuffer(),
    );

    // Place our lantern right in front of the box (2.5m ahead) and take lit night picture
    await act("place", { model: "test-lantern", scale: 1, turn: 0, distanceAhead: 2.5 });
    await act("look");
    const nightLitPng = Buffer.from(
      await (await fetch(`${base}/api/picture`, { headers: { Authorization: `Bearer ${token}` } })).arrayBuffer(),
    );

    const dayImg = decodePngRgba(dayPng);
    const unlitImg = decodePngRgba(nightUnlitPng);
    const litImg = decodePngRgba(nightLitPng);

    // 1) Night sky (upper strip) is much darker than daytime sky
    const daySky = regionStats(dayImg, 100, 10, 860, 120);
    const nightSky = regionStats(unlitImg, 100, 10, 860, 120);
    assert.ok(
      nightSky.luma < daySky.luma * 0.45,
      `night sky (${nightSky.luma.toFixed(1)}) should be much darker than day sky (${daySky.luma.toFixed(1)})`,
    );

    // 2) Night picture is dark yet clearly readable (not pitch-black)
    const nightMid = regionStats(unlitImg, 200, 220, 760, 500);
    assert.ok(
      nightMid.luma >= 20 && nightMid.luma <= 140,
      `unlit night scene should be dark yet readable (got luma=${nightMid.luma.toFixed(1)})`,
    );

    // 3) Lantern visibly illuminates the nearby box and ground (brighter and warmer in center region)
    const unlitCenter = regionStats(unlitImg, 320, 200, 640, 480);
    const litCenter = regionStats(litImg, 320, 200, 640, 480);
    assert.ok(
      litCenter.luma > unlitCenter.luma + 12,
      `lantern should visibly brighten nearby area: lit=${litCenter.luma.toFixed(1)} vs unlit=${unlitCenter.luma.toFixed(1)}`,
    );
    assert.ok(
      litCenter.warmth > unlitCenter.warmth + 10,
      `warm lantern should shift nearby color warmer (R-B): lit=${litCenter.warmth.toFixed(1)} vs unlit=${unlitCenter.warmth.toFixed(1)}`,
    );

    // 4) Place 11 more lanterns (12 total > MAX_REAL_LIGHTS=8) and verify viewer caps real PointLights at 8
    for (let i = 0; i < 11; i++) {
      await act("turn", { degrees: 28 });
      await act("place", { model: "test-lantern", scale: 1, turn: 0, distanceAhead: 3.5 });
    }
    const { default: puppeteer } = await import("puppeteer-core");
    const browser = await puppeteer.launch({
      executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
      headless: true,
      args: ["--no-sandbox", "--enable-webgl", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
    });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 960, height: 540 });
      // The viewer keeps drawing, so its page never goes "network idle": wait for the page
      // itself, then for the viewer to report its state, with time to spare on a slow machine.
      await page.goto(`${base}/`, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForFunction("window.__worldViewer?.getState()?.lighting != null", { timeout: 60000 });
      const liveLighting = await page.evaluate(() => (window as any).__worldViewer.getState().lighting);
      assert.equal(liveLighting.timeOfDay, "night");
      assert.equal(liveLighting.totalModelLights, 12);
      assert.equal(liveLighting.activeRealLights, MAX_REAL_LIGHTS);
      assert.equal(liveLighting.glowOnlyLights, 12 - MAX_REAL_LIGHTS);

      // Verify render.html also enforces the exact same cap
      await page.goto(`${base}/render.html?w=960&h=540&eye=${created.agent.id}`, { waitUntil: "domcontentloaded", timeout: 20000 });
      await page.waitForFunction("window.__rendered === true", { timeout: 15000 });
      const renderLighting = await page.evaluate(() => (window as any).__renderLighting);
      assert.equal(renderLighting.timeOfDay, "night");
      assert.equal(renderLighting.totalModelLights, 12);
      assert.equal(renderLighting.activeRealLights, MAX_REAL_LIGHTS);
      assert.equal(renderLighting.glowOnlyLights, 12 - MAX_REAL_LIGHTS);
    } finally {
      await browser.close();
    }
  } finally {
    server.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    try {
      server.kill("SIGKILL");
    } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
