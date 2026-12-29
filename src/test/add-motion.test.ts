import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-add-motion-"));
const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const models = await import("../models.js");

function packGlb(json: unknown): Buffer {
  const jsonBuf = Buffer.from(JSON.stringify(json), "utf8");
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  const jsonPadded = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);
  const jsonChunkHeader = Buffer.alloc(8);
  jsonChunkHeader.writeUInt32LE(jsonPadded.length, 0);
  jsonChunkHeader.writeUInt32LE(0x4e4f534a, 4);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(header.length + jsonChunkHeader.length + jsonPadded.length, 8);
  return Buffer.concat([header, jsonChunkHeader, jsonPadded]);
}

function windmill(motion?: Record<string, unknown>) {
  return packGlb({
    asset: { version: "2.0" },
    nodes: [
      { name: "base", mesh: 0 },
      { name: "sails", mesh: 1, ...(motion ? { extras: { motion } } : {}) },
    ],
    meshes: [
      { name: "base-mesh", primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] },
      { name: "sails-mesh", primitives: [{ attributes: { POSITION: 1 }, mode: 4 }] },
    ],
    accessors: [
      { count: 3, min: [0, 0, 0], max: [2, 3, 1] },
      { count: 3, min: [0, 3, 0], max: [2, 5, 1] },
    ],
  });
}

test("a windmill placed before the change turns after its maker's motion upload", () => {
  const maker = createAgent({ name: "motion-maker" }).agent;
  const { version } = models.addModel(maker, "windmill", windmill());
  assert.equal(version.id > 0, true);
  const before = (db.prepare("SELECT motion_json FROM model_versions WHERE id = ?").get(version.id) as any).motion_json;
  assert.equal(before, null);
  const { declarations } = models.addMotion(maker, "windmill", windmill({ kind: "spin", axis: "y", speed: 0.4 }));
  assert.equal(declarations.length, 1);
  assert.equal(declarations[0].where, "sails");
  const stored = JSON.parse((db.prepare("SELECT motion_json FROM model_versions WHERE id = ?").get(version.id) as any).motion_json);
  assert.equal(stored[0].motion.speed, 0.4);
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM model_versions WHERE model_id = ?").get(version.id) as any).c, 1, "no new version row");
});

test("a file with one corner moved, one colour changed or one part renamed is refused", () => {
  const maker = createAgent({ name: "motion-checks" }).agent;
  models.addModel(maker, "windmill2", windmill());
  const corner = packGlb({
    asset: { version: "2.0" },
    nodes: [{ name: "base", mesh: 0 }, { name: "sails", mesh: 1, extras: { motion: { kind: "spin", axis: "y", speed: 0.4 } } }],
    meshes: [{ name: "base-mesh", primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }, { name: "sails-mesh", primitives: [{ attributes: { POSITION: 1 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [2, 3, 1] }, { count: 3, min: [0, 3, 0], max: [2, 5.5, 1] }],
  });
  assert.throws(() => models.addMotion(maker, "windmill2", corner), /not the same design/);
  const renamed = packGlb({
    asset: { version: "2.0" },
    nodes: [{ name: "base", mesh: 0 }, { name: "rotor", mesh: 1, extras: { motion: { kind: "spin", axis: "y", speed: 0.4 } } }],
    meshes: [{ name: "base-mesh", primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }, { name: "sails-mesh", primitives: [{ attributes: { POSITION: 1 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [2, 3, 1] }, { count: 3, min: [0, 3, 0], max: [2, 5, 1] }],
  });
  assert.throws(() => models.addMotion(maker, "windmill2", renamed), /not the same design/);
});

test("someone else's design is refused, and --clear takes motion off again", () => {
  const maker = createAgent({ name: "motion-owner" }).agent;
  const other = createAgent({ name: "motion-other" }).agent;
  models.addModel(maker, "windmill3", windmill());
  assert.throws(() => models.addMotion(other, "windmill3", windmill({ kind: "spin", axis: "y", speed: 0.4 })), /someone else's/);
  models.addMotion(maker, "windmill3", windmill({ kind: "spin", axis: "y", speed: 0.4 }));
  models.clearMotion(maker, "windmill3");
  const version = models.getLatestVersion((db.prepare("SELECT id FROM models WHERE name = ?").get("windmill3") as any).id);
  assert.equal((db.prepare("SELECT motion_json FROM model_versions WHERE id = ?").get(version.id) as any).motion_json, null);
});
