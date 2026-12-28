import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// See auth.test.ts's comment on WORLD_DATA_DIR - every addModel call here writes a real
// .glb file (this is exactly the test file whose run once overwrote a real uploaded
// model's file on disk, since a fresh in-memory db restarts its own auto-increment IDs
// from 1, colliding with real model_versions.id-derived file names under data/models/).
process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-test-"));
const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const models = await import("../models.js");
const { validateGlb, ModelValidationError } = await import("../glb-validate.js");

function agent(name: string) {
  return createAgent({ name }).agent;
}

// ---- GLB fixture builder: validateGlb only reads accessor min/max/count from the JSON
// chunk, never the actual vertex bytes - so a minimal test fixture needs no BIN chunk or
// real vertex data at all, just the JSON structure the validator inspects. ----
function packGlb(json: unknown, bin?: Buffer): Buffer {
  const jsonBuf = Buffer.from(JSON.stringify(json), "utf8");
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  const jsonPadded = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);
  const jsonChunkHeader = Buffer.alloc(8);
  jsonChunkHeader.writeUInt32LE(jsonPadded.length, 0);
  jsonChunkHeader.writeUInt32LE(0x4e4f534a, 4);

  const chunks = [jsonChunkHeader, jsonPadded];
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
  const total = header.length + chunks.reduce((n, c) => n + c.length, 0);
  header.writeUInt32LE(total, 8);
  return Buffer.concat([header, ...chunks]);
}

function validGlb(opts: { min?: number[]; max?: number[] } = {}) {
  return packGlb({
    asset: { version: "2.0" },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: opts.min ?? [0, 0, 0], max: opts.max ?? [2, 3, 1] }],
  });
}

function fakePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8); // IHDR chunk length
  Buffer.from("IHDR", "ascii").copy(buf, 12);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test("validateGlb: a plain triangle mesh passes and reports the right triangle count and bounding box", () => {
  const result = validateGlb(validGlb(), 5_000_000, 50_000, 1024);
  assert.equal(result.triangleCount, 1);
  assert.deepEqual(result.naturalSize, { x: 2, y: 3, z: 1 });
});

test("validateGlb: rejects an oversized file before even looking at its contents", () => {
  const big = Buffer.alloc(200, 0);
  assert.throws(() => validateGlb(big, 100, 50_000, 1024), ModelValidationError);
});

test("validateGlb: rejects a file that isn't a glb at all", () => {
  const garbage = Buffer.from("this is not a glb file, just some bytes".repeat(5));
  assert.throws(() => validateGlb(garbage, 5_000_000, 50_000, 1024), /bad magic|not a glb/);
});

test("validateGlb: rejects cameras, lights (node extensions), animations, skins and glTF extensions", () => {
  const withCamera = packGlb({
    asset: { version: "2.0" },
    nodes: [{ camera: 0 }],
    cameras: [{ type: "perspective" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
  });
  assert.throws(() => validateGlb(withCamera, 5_000_000, 50_000, 1024), /camera/);

  const withLight = packGlb({
    asset: { version: "2.0" },
    nodes: [{ extensions: { KHR_lights_punctual: { light: 0 } } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
  });
  assert.throws(() => validateGlb(withLight, 5_000_000, 50_000, 1024), /node extension/);

  const withExtension = packGlb({
    asset: { version: "2.0" },
    extensionsUsed: ["KHR_materials_emissive_strength"],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
  });
  assert.throws(() => validateGlb(withExtension, 5_000_000, 50_000, 1024), /extension/);

  const withAnimation = packGlb({
    asset: { version: "2.0" },
    animations: [{ channels: [], samplers: [] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
  });
  assert.throws(() => validateGlb(withAnimation, 5_000_000, 50_000, 1024), /animation/);

  const withSkin = packGlb({
    asset: { version: "2.0" },
    skins: [{ joints: [0] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
  });
  assert.throws(() => validateGlb(withSkin, 5_000_000, 50_000, 1024), /skin/);
});

test("validateGlb: rejects a buffer or image with an external uri (no links to outside files)", () => {
  const externalBuffer = packGlb({
    asset: { version: "2.0" },
    buffers: [{ uri: "http://example.com/evil.bin", byteLength: 10 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
  });
  assert.throws(() => validateGlb(externalBuffer, 5_000_000, 50_000, 1024), /outside files/);

  const externalImage = packGlb({
    asset: { version: "2.0" },
    images: [{ uri: "../../etc/passwd" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
  });
  assert.throws(() => validateGlb(externalImage, 5_000_000, 50_000, 1024), /outside files/);
});

test("validateGlb: rejects an oversized embedded texture, accepts one within the limit", () => {
  const withBigTexture = packGlb(
    {
      asset: { version: "2.0" },
      images: [{ bufferView: 0, mimeType: "image/png" }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 24 }],
      buffers: [{ byteLength: 24 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
      accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
    },
    fakePng(2048, 2048),
  );
  assert.throws(() => validateGlb(withBigTexture, 5_000_000, 50_000, 1024), /texture/);

  const withOkTexture = packGlb(
    {
      asset: { version: "2.0" },
      images: [{ bufferView: 0, mimeType: "image/png" }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 24 }],
      buffers: [{ byteLength: 24 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
      accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
    },
    fakePng(512, 512),
  );
  assert.doesNotThrow(() => validateGlb(withOkTexture, 5_000_000, 50_000, 1024));
});

test("validateGlb: rejects over the triangle limit", () => {
  const tooManyTriangles = validGlb();
  const json = JSON.parse(
    tooManyTriangles.subarray(20, 20 + tooManyTriangles.readUInt32LE(12)).toString("utf8"),
  );
  json.accessors[0].count = 300_000; // 100,000 triangles at 3 verts/triangle, no indices
  const rebuilt = packGlb(json);
  assert.throws(() => validateGlb(rebuilt, 5_000_000, 50_000, 1024), /triangle/);
});

test("addModel: a bad file is refused with a reason and the model catalog is left unchanged", () => {
  const maker = agent("badfilemaker");
  const before = models.listModels();
  assert.throws(() => models.addModel(maker, "bad-model", Buffer.alloc(0)), models.ModelValidationError);
  assert.deepEqual(models.listModels(), before);
});

test("addModel + name ownership: a model's name belongs to its maker", () => {
  const alice = agent("alicemaker");
  const bob = agent("bobmaker");
  const { model } = models.addModel(alice, "chair", validGlb());
  assert.equal(model.maker_agent_id, alice.id);

  // Someone else can't take the name.
  assert.throws(() => models.addModel(bob, "chair", validGlb()), models.ModelError);

  // The maker re-uploading adds a version, not a new model row.
  const second = models.addModel(alice, "chair", validGlb({ max: [4, 4, 4] }));
  assert.equal(second.model.id, model.id);
  assert.equal(second.version.version, 2);
});

test("resolveModelForPlacement always resolves to the latest version at the moment of placement", () => {
  const maker = agent("versionmaker");
  models.addModel(maker, "evolving", validGlb({ max: [1, 1, 1] }));
  const { version: v1 } = models.resolveModelForPlacement("evolving");
  assert.equal(v1.version, 1);

  models.addModel(maker, "evolving", validGlb({ max: [9, 9, 9] }));
  const { version: v2 } = models.resolveModelForPlacement("evolving");
  assert.equal(v2.version, 2);
  assert.equal(v1.id, models.getModelVersionById(v1.id)?.id); // the old version row itself still exists untouched
});

test("markModelRetired: a retired model is a SOFT delete - rows, files and a dead body's model_version_id all survive it, it is hidden from the catalog, and it stops counting towards the 40-model limit", () => {
  const maker = agent("removetest-maker");
  const { model, version } = models.addModel(maker, "removable", validGlb());

  // Simulate a placement by inserting a body that references this version, the way
  // world-state.ts's doPlaceModel does.
  db.prepare(
    "INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, model_version_id, created_at, updated_at) VALUES ('model', ?, 0, 1, 0, 1, 1, 1, ?, 0, 0)",
  ).run(maker.id, version.id);
  assert.ok(models.isModelPlaced(model.id));

  // Retiring is world-state.ts's doRetireModel (see licences.test.ts); the catalog flag
  // it sets is just this.
  models.markModelRetired(model);

  const stillThere = models.getModel("removable");
  assert.ok(stillThere);
  assert.ok(stillThere!.removed_at != null);
  assert.ok(models.getModelVersionById(version.id)); // the version row itself is untouched
  assert.ok(db.prepare("SELECT * FROM bodies WHERE model_version_id = ?").get(version.id)); // body row kept for replay
  assert.ok(!models.listModels().some((m) => m.name === "removable")); // hidden from the active catalog
  assert.throws(() => models.resolveModelForPlacement("removable"), /removed/);

  // The maker re-uploading revives it - retirement never took the model away from them.
  const revived = models.addModel(maker, "removable", validGlb({ max: [5, 5, 5] }));
  assert.equal(revived.model.id, model.id);
  assert.equal(models.getModel("removable")?.removed_at, null);
  assert.ok(models.listModels().some((m) => m.name === "removable"));

  // Retired models don't count towards the 40-model limit any more - retiring frees a place.
  const lim = agent("retirelimit");
  for (let i = 0; i < 39; i++) models.addModel(lim, `rlim-${i}`, validGlb());
  const last = models.addModel(lim, "rlim-last", validGlb());
  assert.throws(() => models.addModel(lim, "rlim-over", validGlb()), /limit/);
  models.markModelRetired(last.model);
  assert.doesNotThrow(() => models.addModel(lim, "rlim-replacement", validGlb()));
});

test("per-agent model count limit", () => {
  const maker = agent("limittest");
  for (let i = 0; i < 40; i++) {
    models.addModel(maker, `model-${i}`, validGlb());
  }
  assert.throws(() => models.addModel(maker, "one-too-many", validGlb()), /limit/);
});

test("validateGlb/addModel lists named parts - 'so a stray backdrop is easy to notice'", () => {
  const withNames = packGlb({
    asset: { version: "2.0" },
    nodes: [{ name: "Head", mesh: 0 }, { name: "Torso", mesh: 1 }, { name: "Studio_Backdrop", mesh: 2 }],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] },
      { primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] },
      { primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] },
    ],
    accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
  });
  const result = validateGlb(withNames, 5_000_000, 50_000, 1024);
  assert.deepEqual(result.parts, ["Head", "Torso", "Studio_Backdrop"]);

  // No node names at all - falls back to mesh names rather than reporting nothing.
  const meshNamesOnly = packGlb({
    asset: { version: "2.0" },
    meshes: [{ name: "JustAMesh", primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
  });
  assert.deepEqual(validateGlb(meshNamesOnly, 5_000_000, 50_000, 1024).parts, ["JustAMesh"]);

  // Truly nameless - an empty list, not an error.
  assert.deepEqual(validateGlb(validGlb(), 5_000_000, 50_000, 1024).parts, []);

  const maker = agent("partslisttest");
  const uploaded = models.addModel(maker, "parts-test-model", withNames);
  assert.deepEqual(uploaded.parts, ["Head", "Torso", "Studio_Backdrop"]);
});

test("structure limits are set well above real designs: hundreds of parts pass, thousands are refused", () => {
  const nodes = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `n${i}` }));
  const meshes = (n: number) =>
    Array.from({ length: n }, () => ({ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }));
  const accessors = (n: number) => Array.from({ length: n }, () => ({ count: 3, min: [0, 0, 0], max: [1, 1, 1] }));
  // 300 parts: above the biggest real design today (204 nodes) and well under the limit
  assert.doesNotThrow(() =>
    validateGlb(
      packGlb({ asset: { version: "2.0" }, nodes: nodes(300), meshes: meshes(300), accessors: accessors(300) }),
      5_000_000,
      50_000,
      1024,
    ),
  );
  assert.throws(
    () => validateGlb(packGlb({ asset: { version: "2.0" }, nodes: nodes(600), meshes: meshes(1), accessors: accessors(1) }), 5_000_000, 50_000, 1024),
    /too many nodes/,
  );
  assert.throws(
    () => validateGlb(packGlb({ asset: { version: "2.0" }, meshes: meshes(600), accessors: accessors(1) }), 5_000_000, 50_000, 1024),
    /too many meshes/,
  );
  assert.throws(
    () => validateGlb(packGlb({ asset: { version: "2.0" }, meshes: meshes(1), accessors: accessors(1100) }), 5_000_000, 50_000, 1024),
    /too many accessors/,
  );
});
