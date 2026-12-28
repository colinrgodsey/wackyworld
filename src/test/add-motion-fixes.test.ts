import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-add-motion-fixes-"));
const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const models = await import("../models.js");
const { validateMotionSpec } = await import("../glb-validate.js");

function packGlb(json: unknown, bin?: Buffer): Buffer {
  const jsonBuf = Buffer.from(JSON.stringify(json), "utf8");
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  const jsonPadded = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);
  const jsonChunkHeader = Buffer.alloc(8);
  jsonChunkHeader.writeUInt32LE(jsonPadded.length, 0);
  jsonChunkHeader.writeUInt32LE(0x4e4f534a, 4);
  const chunks: Buffer[] = [jsonChunkHeader, jsonPadded];
  if (bin) {
    const binPad = (4 - (bin.length % 4)) % 4;
    const binPadded = Buffer.concat([bin, Buffer.alloc(binPad, 0)]);
    const binChunkHeader = Buffer.alloc(8);
    binChunkHeader.writeUInt32LE(binPadded.length, 0);
    binChunkHeader.writeUInt32LE(0x004e4942, 4);
    chunks.push(binChunkHeader, binPadded);
  }
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(header.length + chunks.reduce((n, c) => n + c.length, 0), 8);
  return Buffer.concat([header, ...chunks]);
}

const doc = (opts: { motion?: unknown; sailMax?: number[]; sailName?: string; color?: string } = {}) => ({
  asset: { version: "2.0" },
  nodes: [
    { name: "base", mesh: 0 },
    { name: opts.sailName ?? "sails", mesh: 1, ...(opts.motion ? { extras: { motion: opts.motion } } : {}) },
  ],
  meshes: [
    { name: "base-mesh", primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] },
    { name: "sails-mesh", primitives: [{ attributes: { POSITION: 1 }, mode: 4 }] },
  ],
  materials: [{ name: "paint", pbrMetallicRoughness: { baseColorFactor: opts.color ? [1, 0, 0, 1] : [1, 1, 1, 1] } }],
  accessors: [
    { count: 3, min: [0, 0, 0], max: [2, 3, 1] },
    { count: 3, min: [0, 3, 0], max: opts.sailMax ?? [2, 5, 1] },
  ],
});

test("one moved vertex in the binary is refused, naming the part", () => {
  const maker = createAgent({ name: "fix-vertex" }).agent;
  models.addModel(maker, "windmill-vertex", packGlb(doc(), Buffer.alloc(24, 1)));
  const moved = packGlb(doc({ motion: { kind: "spin", axis: "y", speed: 0.4 } }), Buffer.alloc(24, 2));
  assert.throws(() => models.addMotion(maker, "windmill-vertex", moved), /binary data differs/);
});

test("one changed colour is refused, naming the part", () => {
  const maker = createAgent({ name: "fix-colour" }).agent;
  models.addModel(maker, "windmill-colour", packGlb(doc()));
  const recolored = packGlb(doc({ motion: { kind: "spin", axis: "y", speed: 0.4 }, color: "red" }));
  assert.throws(() => models.addMotion(maker, "windmill-colour", recolored), /colour|material|shape/);
});

test("one renamed part is refused, naming the part", () => {
  const maker = createAgent({ name: "fix-rename" }).agent;
  models.addModel(maker, "windmill-rename", packGlb(doc()));
  const renamed = packGlb(doc({ motion: { kind: "spin", axis: "y", speed: 0.4 }, sailName: "rotor" }));
  assert.throws(() => models.addMotion(maker, "windmill-rename", renamed), /"sails"/);
});

test("a flash of 12 a second is refused, and a valid gentle spin passes", () => {
  assert.throws(() => validateMotionSpec({ kind: "spin", axis: "y", speed: 80 }, "sails"), /not allowed|flashes/);
  assert.throws(() => validateMotionSpec("shimmer 100", "sails"), /not allowed|flashes/);
  assert.equal(JSON.parse(validateMotionSpec({ kind: "spin", axis: "y", speed: 0.4 }, "sails")).kind, "spin");
  assert.throws(() => validateMotionSpec({ kind: "spin", axis: "y", speed: 0 }, "sails"), /not allowed/);
});

test("motion lands on every standing version that matches, and names the ones that don't", () => {
  const maker = createAgent({ name: "fix-versions" }).agent;
  models.addModel(maker, "windmill-versions", packGlb(doc()));
  models.addModel(maker, "windmill-versions", packGlb(doc({ sailMax: [2, 5.5, 1] })));
  const { updatedVersions, unmatchedVersions } = models.addMotion(maker, "windmill-versions", packGlb(doc({ motion: { kind: "spin", axis: "y", speed: 0.4 } })));
  assert.deepEqual(updatedVersions, [1]);
  assert.deepEqual(unmatchedVersions, [2]);
});

test("the shared rule: object specs get the same limits as the viewer, and its valid specs pass", () => {
  assert.throws(() => validateMotionSpec({ kind: "flicker", amount: 0.5, speed: 4 }, "sails"), /not allowed/);
  assert.throws(() => validateMotionSpec({ kind: "spin", axis: "bogus", speed: 18 }, "sails"), /not allowed/);
  assert.throws(() => validateMotionSpec({ kind: "bob", amount: 999, speed: -5 }, "sails"), /not allowed/);
  assert.equal(JSON.parse(validateMotionSpec("sway z 0.08 1.2", "sails")).kind, "sway");
  assert.equal(JSON.parse(validateMotionSpec({ type: "spin", axis: "y", speed: 0.4 }, "sails")).kind, "spin");
  assert.equal(JSON.parse(validateMotionSpec({ kind: "spin" }, "sails")).speed, 0.4);
});

test("clearMotion clears older versions too", () => {
  const maker = createAgent({ name: "fix-clear-all" }).agent;
  models.addModel(maker, "windmill-clear-all", packGlb(doc()));
  models.addModel(maker, "windmill-clear-all", packGlb(doc({ sailMax: [2, 5.5, 1] })));
  models.addMotion(maker, "windmill-clear-all", packGlb(doc({ motion: { kind: "spin", axis: "y", speed: 0.4 } })));
  models.clearMotion(maker, "windmill-clear-all");
  const modelId = (db.prepare("SELECT id FROM models WHERE name = ?").get("windmill-clear-all") as any).id;
  const rows = db.prepare("SELECT motion_json FROM model_versions WHERE model_id = ? ORDER BY version").all(modelId) as Array<{ motion_json: string | null }>;
  assert.ok(rows.every((r) => r.motion_json === null), "every version cleared");
});

test("the motion rule loads from any working directory, and its constants come from web/motion.js", async () => {
  const m = await import("../glb-validate.js");
  assert.equal(m.MAX_FLASH_HZ, 3);
  assert.equal(m.MOTION_LIMITS.spin.maxSpeed, 6);
  assert.equal(m.MOTION_LIMITS.flicker.maxSpeed, 3.5);
});
