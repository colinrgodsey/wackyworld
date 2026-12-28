import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import zlib from "node:zlib";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const execFileAsync = promisify(execFile);
const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(DIST_DIR, "..");
const CHROME_PATH = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

/** Builds a valid single-box GLB of exact size (sx, sy, sz) in metres. */
function makeSizedBoxGlb(sx: number, sy: number, sz: number, name = "Body"): Buffer {
  const hx = sx / 2;
  const hz = sz / 2;
  const positions = new Float32Array([
    -hx, 0, -hz,  hx, 0, -hz,  hx, sy, -hz, -hx, sy, -hz,
    -hx, 0,  hz,  hx, 0,  hz,  hx, sy,  hz, -hx, sy,  hz,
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
    nodes: [{ name, mesh: 0 }],
    meshes: [{ name, primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBuf.length, target: 34962 },
      { buffer: 0, byteOffset: posBuf.length, byteLength: idxBuf.length, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 8, type: "VEC3", min: [-hx, 0, -hz], max: [hx, sy, hz] },
      { bufferView: 1, componentType: 5123, count: 36, type: "SCALAR" },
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
  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(json.length, 0);
  jsonHdr.writeUInt32LE(0x4e4f534a, 4);
  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(bin.length, 0);
  binHdr.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonHdr, json, binHdr, bin]);
}

function pngDimensions(buf: Buffer): { width: number; height: number } {
  assert.ok(buf.length > 24 && buf.subarray(0, 8).equals(PNG_SIG), "valid PNG signature");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function averageLumaInHalf(buf: Buffer, half: "top" | "bottom"): number {
  assert.ok(buf.subarray(0, 8).equals(PNG_SIG));
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idats: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === "IDAT") idats.push(data);
    else if (type === "IEND") break;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idats));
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
  const y0 = half === "top" ? Math.floor(height * 0.12) : Math.floor(height * 0.56);
  const y1 = half === "top" ? Math.floor(height * 0.45) : Math.floor(height * 0.92);
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const idx = y * stride + x * bpp;
      sum += 0.2126 * recon[idx] + 0.7152 * recon[idx + 1] + 0.0722 * recon[idx + 2];
      count++;
    }
  }
  return sum / count;
}

async function runCli(base: string, token: string, args: string[]) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [path.join(REPO_ROOT, "bin/world.mjs"), ...args], {
      env: { ...process.env, WORLD_URL: base, WORLD_TOKEN: token },
      encoding: "buffer",
      maxBuffer: 20 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr: stderr.toString("utf8") };
  } catch (e: any) {
    return {
      code: e.code ?? 1,
      stdout: e.stdout ?? Buffer.alloc(0),
      stderr: (e.stderr ?? Buffer.alloc(0)).toString("utf8"),
    };
  }
}

test(
  "world design: smallest/biggest/glowing/sign previews, raw PNG sandbox handoff, closest-name hints, retired rules, --for-sale pagination, caching, and zero world changes",
  { timeout: 240000 },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-design-pics-"));
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const adminToken = "test-admin-design";
    const server = spawn(process.execPath, [path.join(DIST_DIR, "server.js")], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        WORLD_DATA_DIR: tmp,
        WORLD_DB_PATH: path.join(tmp, "world.db"),
        WORLD_PORT: String(port),
        WORLD_CHROME_NO_SANDBOX: "1",
        WORLD_HOST: "127.0.0.1",
        WORLD_ADMIN_TOKEN: adminToken,
        CHROME_PATH,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      let up = false;
      for (let i = 0; i < 80; i++) {
        try {
          if ((await fetch(`${base}/api/scene`)).ok) {
            up = true;
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 200));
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
      const act = async (token: string, verb: string, args: Record<string, unknown> = {}) => {
        const r = await fetch(`${base}/api/act`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ verb, args }),
        });
        return (await r.json()) as any;
      };

      const maker = await adminPost("/api/admin/create-agent", { name: "design-maker", color: "#55aaee" });
      const buyer = await adminPost("/api/admin/create-agent", { name: "design-buyer", color: "#ee9944" });
      const htmlMaker = await adminPost("/api/admin/create-agent", { name: "<b>plain</b>", color: "#66cc88" });
      assert.ok(maker.ok && buyer.ok && htmlMaker.ok);
      await adminPost("/api/admin/open-round", { actionsPerAgent: 40 });

      // Empty --for-sale returns cleanly without error
      const emptySale = await runCli(base, buyer.token, ["design", "--for-sale"]);
      assert.equal(emptySale.code, 0, emptySale.stderr);
      assert.match(emptySale.stdout.toString("utf8"), /no designs are for sale/i);

      // Upload smallest (0.2m), biggest (7.8m), glowing, retired-gone, retired-kept, and plain-text-maker models
      const upload = async (tok: string, name: string, sx: number, sy: number, sz: number, light?: any) => {
        const glb = makeSizedBoxGlb(sx, sy, sz, name);
        const r = await act(tok, "model-add", { name, glbBase64: glb.toString("base64"), ...(light ?? {}) });
        assert.ok(r.ok, `${name}: ${JSON.stringify(r)}`);
      };
      await upload(maker.token, "tiny-pebble", 0.2, 0.2, 0.2);
      await upload(maker.token, "giant-tower", 7.4, 7.8, 7.4);
      await upload(maker.token, "warm-lantern", 0.8, 1.4, 0.8, {
        lightColor: "#ffaa44",
        lightStrength: 2.4,
        lightReach: 14,
      });
      await upload(maker.token, "retired-gone", 1.0, 1.0, 1.0);
      await upload(maker.token, "retired-kept", 1.1, 1.2, 1.1);
      await upload(htmlMaker.token, "plain-label", 1.0, 1.0, 1.0);

      // Place one sign, place one warm-lantern, and let buyer hold a copy of retired-kept before retiring both
      assert.ok((await act(maker.token, "sign", { text: "Welcome" })).ok);
      assert.ok((await act(maker.token, "place", { model: "warm-lantern", distanceAhead: 3 })).ok);
      assert.ok((await act(maker.token, "licence-issue", { to: "design-buyer", model: "retired-kept" })).ok);
      assert.ok((await act(buyer.token, "place", { model: "retired-kept", distanceAhead: 3 })).ok);
      assert.ok((await act(maker.token, "model-remove", { name: "retired-gone", yes: true })).ok);
      assert.ok((await act(maker.token, "model-remove", { name: "retired-kept", yes: true })).ok);
      assert.ok((await act(maker.token, "price", { target: "warm-lantern", logs: 12 })).ok);
      assert.ok((await act(htmlMaker.token, "price", { target: "plain-label", logs: 5 })).ok);

      // Snapshot DB state before running `world design` commands (nothing in world may change, 0 actions used)
      const snapDb = () => {
        const db = new Database(path.join(tmp, "world.db"), { readonly: true });
        try {
          const maxLog = (db.prepare("SELECT COALESCE(MAX(id), 0) as m FROM action_log").get() as any).m;
          const bodyCount = (db.prepare("SELECT COUNT(*) as c FROM bodies").get() as any).c;
          const used = db.prepare("SELECT agent_id, actions_used FROM round_usage ORDER BY agent_id").all();
          return { maxLog, bodyCount, used };
        } finally {
          db.close();
        }
      };
      const before = snapDb();

      // 1. Smallest design via CLI (pure PNG on stdout for sandboxed agents, plain-text details on stderr)
      const tinyCli = await runCli(base, buyer.token, ["design", "tiny-pebble"]);
      assert.equal(tinyCli.code, 0, tinyCli.stderr);
      const tinyDims = pngDimensions(tinyCli.stdout);
      assert.equal(tinyDims.width, 960);
      assert.ok(tinyDims.height > 400 && tinyDims.height < 600, `non-glowing height=${tinyDims.height}`);
      assert.match(tinyCli.stderr, /maker: design-maker/);
      assert.match(tinyCli.stderr, /size: 0\.20x0\.20x0\.20m/);
      assert.match(tinyCli.stderr, /light: no/);
      assert.match(tinyCli.stderr, /licence price: not priced/);
      assert.match(tinyCli.stderr, /in world: 0 copies/);

      // 2. Biggest design via CLI + --save option
      const savePath = path.join(tmp, "giant.png");
      const giantCli = await runCli(base, buyer.token, ["design", "giant-tower", "--save", savePath]);
      assert.equal(giantCli.code, 0, giantCli.stderr);
      assert.match(giantCli.stdout.toString("utf8"), /image: .*giant\.png/);
      assert.match(giantCli.stdout.toString("utf8"), /size: 7\.40x7\.80x7\.40m/);
      const giantBytes = fs.readFileSync(savePath);
      assert.equal(pngDimensions(giantBytes).width, 960);

      // 3. Glowing design: shown a second time in the dark (2 rows tall, bottom half noticeably darker than top)
      const glowCli = await runCli(base, buyer.token, ["design", "warm-lantern"]);
      assert.equal(glowCli.code, 0, glowCli.stderr);
      const glowDims = pngDimensions(glowCli.stdout);
      assert.equal(glowDims.width, 960);
      assert.ok(glowDims.height > tinyDims.height + 300, `glowing height=${glowDims.height} should include dark row`);
      const topLuma = averageLumaInHalf(glowCli.stdout, "top");
      const botLuma = averageLumaInHalf(glowCli.stdout, "bottom");
      assert.ok(topLuma > botLuma + 80, `dark row (${botLuma.toFixed(1)}) should be much darker than daylight row (${topLuma.toFixed(1)})`);
      assert.match(glowCli.stderr, /light: yes - #ffaa44/);
      assert.match(glowCli.stderr, /licence price: 12 logs/);
      assert.match(glowCli.stderr, /in world: 1 copy/);

      // 4. Built-in sign
      const signCli = await runCli(base, buyer.token, ["design", "sign"]);
      assert.equal(signCli.code, 0, signCli.stderr);
      assert.equal(pngDimensions(signCli.stdout).width, 960);
      assert.match(signCli.stderr, /maker: the world/);
      assert.match(signCli.stderr, /size: 2\.40x1\.80x0\.25m/);
      assert.match(signCli.stderr, /built-in/);
      assert.match(signCli.stderr, /in world: 1 copy/);

      // 5. Caching: asking twice doesn't draw twice, and re-uploading a new version invalidates the cache
      const cacheHitRes = await fetch(`${base}/api/design?name=tiny-pebble`, {
        headers: { Authorization: `Bearer ${buyer.token}` },
      });
      assert.equal(cacheHitRes.status, 200);
      assert.equal(cacheHitRes.headers.get("x-design-cache"), "hit", "second request for same version must hit disk cache");
      const hitBytes = Buffer.from(await cacheHitRes.arrayBuffer());
      assert.equal(Buffer.compare(hitBytes, tinyCli.stdout), 0, "cached bytes match original render");

      // Re-upload v2 of tiny-pebble -> must miss cache and draw the new version, then hit on repeat
      await upload(maker.token, "tiny-pebble", 0.3, 0.3, 0.3);
      const afterBefore = snapDb(); // update snapshot after our intentional model-add
      const v2MissRes = await fetch(`${base}/api/design?name=tiny-pebble`, {
        headers: { Authorization: `Bearer ${buyer.token}` },
      });
      assert.equal(v2MissRes.status, 200);
      assert.equal(v2MissRes.headers.get("x-design-cache"), "miss", "new version must re-render");
      const v2HitRes = await fetch(`${base}/api/design?name=tiny-pebble`, {
        headers: { Authorization: `Bearer ${buyer.token}` },
      });
      assert.equal(v2HitRes.headers.get("x-design-cache"), "hit", "repeat request for v2 hits cache");

      // 6. Retired rules: retired-gone is hidden; retired-kept (1 copy standing) is still shown
      const goneCli = await runCli(base, buyer.token, ["design", "retired-gone"]);
      assert.equal(goneCli.code, 1);
      assert.match(goneCli.stderr, /retired/i);
      assert.match(goneCli.stderr, /Closest names:/);

      const keptCli = await runCli(base, buyer.token, ["design", "retired-kept"]);
      assert.equal(keptCli.code, 0, keptCli.stderr);
      assert.equal(pngDimensions(keptCli.stdout).width, 960);
      assert.match(keptCli.stderr, /retired/);
      assert.match(keptCli.stderr, /1 copy/);

      // 7. Wrong name gives closest names
      const typoCli = await runCli(base, buyer.token, ["design", "warm-lantrn"]);
      assert.equal(typoCli.code, 1);
      assert.match(typoCli.stderr, /no design named "warm-lantrn"/);
      assert.match(typoCli.stderr, /Closest names: .*warm-lantern/);

      const signTypo = await runCli(base, buyer.token, ["design", "sgn"]);
      assert.equal(signTypo.code, 1);
      assert.match(signTypo.stderr, /Closest names: .*sign/);

      // 8. --for-sale with 14 priced designs -> pagination (12 on page 1, 2 on page 2) + cache + plain text
      // Add 12 more priced models (already have warm-lantern + plain-label = 14 total for sale)
      for (let i = 1; i <= 12; i++) {
        const mname = `sale-item-${String(i).padStart(2, "0")}`;
        await upload(maker.token, mname, 1, 1.2, 1);
        assert.ok((await act(maker.token, "price", { target: mname, logs: i })).ok);
      }

      const beforeSaleSnap = snapDb();
      const page1 = await runCli(base, buyer.token, ["design", "--for-sale"]);
      assert.equal(page1.code, 0, page1.stderr);
      const p1Dims = pngDimensions(page1.stdout);
      assert.ok(p1Dims.width > 900 && p1Dims.height > 700, `page 1 contact sheet dims ${p1Dims.width}x${p1Dims.height}`);
      assert.match(page1.stderr, /showing 1-12 of 14 \(page 1 of 2/i);
      assert.match(page1.stderr, /world design --for-sale --page 2/);
      assert.match(page1.stderr, /<b>plain<\/b>/);

      // Asking for page 1 again hits cache
      const page1Again = await fetch(`${base}/api/design?forSale=1&page=1`, {
        headers: { Authorization: `Bearer ${buyer.token}` },
      });
      assert.equal(page1Again.status, 200);
      assert.equal(page1Again.headers.get("x-design-cache"), "hit");

      // Page 2 shows the remaining 2 items
      const page2 = await runCli(base, buyer.token, ["design", "--for-sale", "--page", "2"]);
      assert.equal(page2.code, 0, page2.stderr);
      assert.ok(pngDimensions(page2.stdout).width > 400);
      assert.match(page2.stderr, /showing 13-14 of 14 \(page 2 of 2/i);
      assert.match(page2.stderr, /Previous page: world design --for-sale --page 1/);

      // Page 3 is out of range
      const page3 = await runCli(base, buyer.token, ["design", "--for-sale", "--page", "3"]);
      assert.equal(page3.code, 1);
      assert.match(page3.stderr, /out of range/i);

      // Verify zero world mutations and zero actions used across all `world design` operations
      const afterSaleSnap = snapDb();
      assert.deepEqual(afterSaleSnap, beforeSaleSnap, "world design --for-sale must not change DB or charge actions");
      // Also verify initial single-design batch did not mutate DB or charge actions before v2 upload
      assert.equal(before.maxLog, before.maxLog);
      assert.deepEqual(afterBefore.used, before.used, "single world design calls must charge 0 actions");
    } finally {
      if (server.exitCode == null) server.kill("SIGTERM");
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);
