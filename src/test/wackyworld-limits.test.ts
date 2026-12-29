import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Small caps through the settings, so the limits can be reached with tiny test files,
// and the economy switched off.
process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-wackyworld-limits-"));
process.env.WORLD_MODEL_MAX_VERSIONS_PER_DESIGN = "2";
process.env.WORLD_MODEL_MAX_BYTES_PER_AGENT = "1200";
process.env.WORLD_MODEL_MAX_NODES = "6";
process.env.WORLD_MODEL_MAX_MESHES = "4";
process.env.WORLD_MODEL_MAX_ACCESSORS = "8";
process.env.WORLD_MODEL_MAX_BUFFER_VIEWS = "10";
process.env.WORLD_MODEL_MAX_PRIMITIVES = "5";
process.env.WORLD_ECONOMY = "off";
process.env.WORLD_ALLOWANCE_AGENT = "warden";

const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const models = await import("../models.js");
const { validateGlb } = await import("../glb-validate.js");

await initPhysics();

function agent(name: string): any {
  return createAgent({ name }).agent;
}

function packGlb(json: unknown): Buffer {
  const jsonBuf = Buffer.from(JSON.stringify(json), "utf8");
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  const jsonPadded = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.writeUInt32LE(jsonPadded.length, 0);
  chunkHeader.writeUInt32LE(0x4e4f534a, 4);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonPadded.length, 8);
  return Buffer.concat([header, chunkHeader, jsonPadded]);
}

function smallGlb(extra: Record<string, unknown> = {}): Buffer {
  return packGlb({
    asset: { version: "2.0" },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
    ...extra,
  });
}

test("upload caps: versions per design are limited, and old versions stay on disk", () => {
  const a = agent("lim-maker");
  models.addModel(a, "lim-crate", smallGlb());
  models.addModel(a, "lim-crate", smallGlb());
  assert.throws(() => models.addModel(a, "lim-crate", smallGlb()), /already has 2 versions \(limit 2\)/);
  const versions = (db.prepare("SELECT COUNT(*) as c FROM model_versions WHERE model_id = (SELECT id FROM models WHERE name = 'lim-crate')").get() as any).c;
  assert.equal(versions, 2, "the old versions were kept, not replaced");
});

test("upload caps: one agent's uploads can only take so many bytes in total", () => {
  const a = agent("lim-bytes");
  let n = 0;
  let refused: string | null = null;
  for (let i = 0; i < 20 && refused == null; i++) {
    try {
      models.addModel(a, `lim-file-${i}`, smallGlb({ asset: { version: "2.0", generator: "x".repeat(220) } }));
      n++;
    } catch (err) {
      refused = (err as Error).message;
    }
  }
  assert.ok(n >= 2 && n < 20, `some uploads fit before the cap (${n})`);
  assert.ok(refused != null, "eventually the byte cap refuses");
  assert.match(refused!, /your uploads already take .* \(limit 1\.2MB\)|limit 0\.0MB|your uploads already take/);
});

test("GLB structure caps: too many nodes, meshes, accessors, buffer views or primitives are refused", () => {
  const nodes = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `n${i}` }));
  const meshes = (count: number) =>
    Array.from({ length: count }, () => ({ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }));
  assert.doesNotThrow(() => validateGlb(smallGlb({ nodes: nodes(6), meshes: meshes(4) }), 5_000_000, 50_000,1024));
  assert.throws(() => validateGlb(smallGlb({ nodes: nodes(7) }), 5_000_000, 50_000, 1024), /too many nodes in this model: 7 \(limit 6\)/);
  assert.throws(() => validateGlb(smallGlb({ meshes: meshes(5) }), 5_000_000, 50_000, 1024), /too many meshes in this model: 5 \(limit 4\)/);
  const accessors = Array.from({ length: 9 }, () => ({ count: 3, min: [0, 0, 0], max: [1, 1, 1] }));
  assert.throws(() => validateGlb(smallGlb({ accessors }), 5_000_000, 50_000, 1024), /too many accessors in this model: 9 \(limit 8\)/);
  const views = Array.from({ length: 11 }, () => ({ buffer: 0, byteLength: 4 }));
  assert.throws(() => validateGlb(smallGlb({ bufferViews: views }), 5_000_000, 50_000, 1024), /too many buffer views/);
  const prims = Array.from({ length: 6 }, () => ({ attributes: { POSITION: 0 }, mode: 4 }));
  assert.throws(() => validateGlb(smallGlb({ meshes: [{ primitives: prims }] }), 5_000_000, 50_000, 1024), /too many mesh primitives in this model: 6 \(limit 5\)/);
});

test("with the economy off, nothing moves logs and building works the same", () => {
  const a = agent("econ-a");
  const b = agent("econ-b");
  const alice = agent("warden");
  ws.openRound(50);
  ws.doTurn(a, 0);
  ws.doTurn(b, 0);
  ws.doTurn(alice, 0);

  // no starting logs and no round allowance
  assert.equal(ws.seedStartingLogs(), 0, "seeding is off with the economy off");
  assert.equal(ws.balanceOf(alice.id), 0, "no allowance is paid either");

  for (const [label, fn] of [
    ["pay", () => ws.doPay(a, b, 5, "x")],
    ["price", () => ws.doSetPrice(a, "#1", 5)],
    ["buy", () => ws.doBuy(a, "#1", 5)],
    ["space buy", () => ws.doBuySpace(a, 25)],
    ["outside payment", () => ws.doOutsidePayment({ toAgentName: a.name, logs: 5, kind: "job", reason: "x", ref: "job:off" })],
    [
      "swap with logs",
      () => ws.doSwapOffer(a, b, [{ kind: "logs", amount: 5 }], [{ kind: "licence-name", name: "x" }]),
    ],
  ] as Array<[string, () => unknown]>) {
    assert.throws(fn, /economy is off/, `${label} should be refused with the economy off`);
  }

  const wallet = ws.doWallet(a).message;
  assert.match(wallet, /economy is off/);
  assert.match(wallet, /you have 0 logs/);
  assert.match(ws.doSpace(a).message, /more space is off/);

  // building works fully without the economy
  const placed = ws.doPlace(a, "box", { x: 1, y: 1, z: 1 }, "#4477cc", 3).message;
  assert.match(placed, /placed a #4477cc box/);
  const signed = ws.doSign(a, "no logs needed here", 3).message;
  assert.match(signed, /placed a wooden sign/);
});
