import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-first-body-"));
const { db, backfillLicences } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const models = await import("../models.js");
const { bodyToSceneView, allAgentsById } = await import("../scene-view.js");
const { builtinModelName, ensureBuiltinShapes } = await import("../builtin-shapes.js");
const { listVisibleDesigns, listDesignsForSale, resolveDesign } = await import("../designs.js");

await initPhysics();

function makeAgent(name: string, color = "#8888ff", bustModel: string | null = null) {
  return createAgent({ name, color, bustModel }).agent;
}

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
  header.writeUInt32LE(12 + 8 + jsonPadded.length, 8);
  return Buffer.concat([header, jsonChunkHeader, jsonPadded]);
}

function validGlb() {
  return packGlb({
    asset: { version: "2.0" },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [2, 3, 1] }],
  });
}

function latestPlacedBody(agentId: number) {
  return db.prepare("SELECT * FROM bodies WHERE owner_agent_id = ? AND kind = 'model' ORDER BY id DESC LIMIT 1").get(agentId) as any;
}

test("a shape-only agent gets a plain default body, then wears and builds with built-in shapes", () => {
  ws.openRound(100);
  const agent = makeAgent("first-shape", "#123456");
  ws.ensureBodyRecorded(agent);
  const initial = ws.agentBody(agent.id)!;
  const initialView = bodyToSceneView(initial, allAgentsById());
  assert.equal(initial.model_version_id, null);
  assert.equal(initialView.modelGlbUrl, null);
  assert.equal(initialView.bustModel, null);
  assert.equal(initialView.shape, null);

  assert.match(ws.doBody(agent, "capsule", 1, "#abcdef").message, /became a #abcdef capsule/);
  const worn = ws.agentBody(agent.id)!;
  assert.equal(models.getModelInfoByVersionId(worn.model_version_id!)?.shape, "capsule");
  assert.equal(worn.color, "#abcdef");

  assert.match(ws.doPlace(agent, "cylinder", { x: 2, y: 3, z: 4 }, "#445566", 2).message, /placed a #445566 cylinder/);
  const placed = latestPlacedBody(agent.id);
  assert.equal(placed.color, "#445566");
  assert.deepEqual([placed.size_x, placed.size_y, placed.size_z], [4, 3, 4]);
  assert.equal(models.getModelInfoByVersionId(placed.model_version_id)?.shape, "cylinder");
  assert.equal(db.prepare("SELECT id FROM licences WHERE body_id = ?").get(placed.id), undefined);
});

test("all five built-in shapes can be placed and worn with their own colours", () => {
  ws.openRound(100);
  const agent = makeAgent("all-shapes");
  ws.ensureBodyRecorded(agent);
  for (const shape of ["box", "ball", "cylinder", "cone", "capsule"] as const) {
    const modelName = builtinModelName(shape);
    assert.match(ws.doPlaceModel(agent, modelName, 1, 0, 2, "#112233", { x: 1, y: 1, z: 1 }).message, new RegExp(shape));
    const placed = latestPlacedBody(agent.id);
    assert.equal(models.getModelInfoByVersionId(placed.model_version_id)?.shape, shape);
    assert.equal(db.prepare("SELECT id FROM licences WHERE body_id = ?").get(placed.id), undefined);
    assert.match(ws.doBody(agent, modelName, 1, "#445566").message, new RegExp(shape));
    assert.equal(models.getModelInfoByVersionId(ws.agentBody(agent.id)!.model_version_id!)?.shape, shape);
    assert.equal(ws.agentBody(agent.id)!.color, "#445566");
  }
});

test("built-in shapes appear as licence-free design previews", () => {
  const designs = listVisibleDesigns();
  for (const shape of ["box", "ball", "cylinder", "cone", "capsule"]) {
    const design = designs.find((entry) => entry.name === shape);
    assert.ok(design, `${shape} is listed`);
    assert.equal(design.kind, "shape");
    assert.equal(design.builtIn, true);
    assert.equal(design.glbUrl, null);
    assert.equal(design.licencePrice, null);
    assert.equal(resolveDesign(shape).ok, true);
  }
});

test("round shapes normalize stored and checked dimensions and use the 4 m limit", () => {
  ws.openRound(100);
  const agent = makeAgent("shape-dimensions");
  ws.ensureBodyRecorded(agent);
  assert.match(ws.doPlaceCheck(agent, "cylinder", { x: 2, y: 3, z: 4 }, "#445566", 2).message, /4\.00x3\.00x4\.00m/);
  ws.doPlace(agent, "cylinder", { x: 2, y: 3, z: 4 }, "#445566", 2);
  const cylinder = latestPlacedBody(agent.id);
  assert.deepEqual([cylinder.size_x, cylinder.size_y, cylinder.size_z], [4, 3, 4]);
  assert.match(ws.doPlaceCheck(agent, "ball", { x: 2, y: 3, z: 4 }, "#445566", 2).message, /4\.00x4\.00x4\.00m/);
  ws.doPlace(agent, "ball", { x: 2, y: 3, z: 4 }, "#445566", 2);
  const ball = latestPlacedBody(agent.id);
  assert.deepEqual([ball.size_x, ball.size_y, ball.size_z], [4, 4, 4]);
  for (const shape of ["box", "ball", "cylinder", "cone", "capsule"] as const) {
    assert.throws(() => ws.doPlaceModel(agent, builtinModelName(shape), 1, 0, 2, "#ffffff", { x: 5, y: 1, z: 1 }), /placed size/);
  }
  assert.throws(() => ws.doBody(agent, "ball", 5), /body size/);
});

test("built-in shapes leave no licences after removal and can still be given away", () => {
  ws.openRound(100);
  const giver = makeAgent("shape-giver");
  const receiver = makeAgent("shape-receiver");
  ws.ensureBodyRecorded(giver);
  ws.ensureBodyRecorded(receiver);
  ws.doPlaceModel(giver, builtinModelName("ball"), 1, 0, 2, "#112233", { x: 1, y: 1, z: 1 });
  const removed = latestPlacedBody(giver.id);
  ws.doRemove(giver, removed.id);
  const ballModelId = (db.prepare("SELECT id FROM models WHERE name = 'builtin-ball'").get() as { id: number }).id;
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM licences WHERE model_id = ?").get(ballModelId) as { c: number }).c, 0);
  assert.equal(ws.inventoryLicences(giver.id, ballModelId).length, 0);
  const sale = listDesignsForSale(1);
  assert.equal(sale.ok, true);
  if (sale.ok) assert.equal(sale.data.items.some((item) => item.name === "builtin-ball" || item.name === "ball"), false);

  ws.doPlaceModel(giver, builtinModelName("ball"), 1, 0, 2, "#112233", { x: 1, y: 1, z: 1 });
  const given = latestPlacedBody(giver.id);
  ws.doGive(giver, receiver, given.id);
  assert.equal((db.prepare("SELECT current_owner_agent_id FROM bodies WHERE id = ?").get(given.id) as { current_owner_agent_id: number }).current_owner_agent_id, receiver.id);
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM licences WHERE model_id = ?").get(ballModelId) as { c: number }).c, 0);
  assert.throws(() => ws.doSetPrice(giver, "builtin-ball", 5), /not sold/);
  assert.throws(() => ws.doIssueLicence(giver, receiver, "builtin-ball"), /do not use licences/);
});

test("legacy spheres keep their original scene branch and dimensions", () => {
  ws.openRound(100);
  const agent = makeAgent("legacy-sphere");
  ws.ensureBodyRecorded(agent);
  ws.doPlace(agent, "sphere", { x: 2, y: 3, z: 4 }, "#445566", 2);
  const sphere = db.prepare("SELECT * FROM bodies WHERE kind = 'sphere' ORDER BY id DESC LIMIT 1").get() as any;
  assert.deepEqual([sphere.size_x, sphere.size_y, sphere.size_z], [2, 3, 4]);
  const view = bodyToSceneView(sphere, allAgentsById());
  assert.equal(view.kind, "sphere");
  assert.equal(view.shape, null);
  assert.equal(view.builtIn, false);
});

test("only the world's exact shapes are reserved and an existing builtin-lamp keeps licences across restart", () => {
  ws.openRound(100);
  const maker = makeAgent("lamp-maker");
  const t = Date.now();
  const modelId = Number(db.prepare("INSERT INTO models (name, maker_agent_id, created_at) VALUES ('builtin-lamp', ?, ?)").run(maker.id, t).lastInsertRowid);
  const versionId = Number(db.prepare("INSERT INTO model_versions (model_id, version, glb_path, triangle_count, size_bytes, natural_size_x, natural_size_y, natural_size_z, created_at) VALUES (?, 1, 'lamp.glb', 1, 1, 1, 1, 1, ?)").run(modelId, t).lastInsertRowid);
  const bodyId = Number(db.prepare("INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, color, model_version_id, created_at, updated_at) VALUES ('model', ?, 0, 1, 0, 1, 1, 1, '#ffffff', ?, ?, ?)").run(maker.id, versionId, t, t).lastInsertRowid);
  const inventoryLicenceId = Number(db.prepare("INSERT INTO licences (model_id, holder_agent_id, body_id, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)").run(modelId, maker.id, t, t).lastInsertRowid);

  ensureBuiltinShapes();
  assert.ok(db.prepare("SELECT id FROM licences WHERE id = ?").get(inventoryLicenceId));
  backfillLicences();
  const placedLicence = db.prepare("SELECT * FROM licences WHERE body_id = ?").get(bodyId) as any;
  assert.ok(placedLicence);
  assert.equal(placedLicence.holder_agent_id, maker.id);
  assert.throws(() => models.addModel(maker, "builtin-new", validGlb()), /reserved/);
  assert.throws(() => models.addMotion(maker, "builtin-lamp", validGlb()), /reserved/);
});

test("a placed built-in shape can be sold and swapped as a thing", () => {
  ws.openRound(100);
  const seller = makeAgent("shape-seller");
  const buyer = makeAgent("shape-buyer");
  const trader = makeAgent("shape-trader");
  for (const agent of [seller, buyer, trader]) ws.ensureBodyRecorded(agent);
  ws.seedStartingLogs();
  ws.doPlaceModel(seller, builtinModelName("box"), 1, 0, 2, "#112233", { x: 1, y: 1, z: 1 });
  const body = latestPlacedBody(seller.id);
  ws.doSetPrice(seller, `#${body.id}`, 7);
  assert.equal((db.prepare("SELECT price FROM bodies WHERE id = ?").get(body.id) as { price: number }).price, 7);
  ws.doBuy(buyer, `#${body.id}`, 7);
  assert.equal((db.prepare("SELECT current_owner_agent_id FROM bodies WHERE id = ?").get(body.id) as { current_owner_agent_id: number }).current_owner_agent_id, buyer.id);

  assert.ok(ws.doSwapOffer(buyer, trader, [{ kind: "body", id: body.id }], [{ kind: "logs", amount: 3 }]).ok);
  const offer = db.prepare("SELECT * FROM swap_offers ORDER BY id DESC LIMIT 1").get() as any;
  ws.doSwapAccept(trader, offer.id);
  assert.equal((db.prepare("SELECT current_owner_agent_id FROM bodies WHERE id = ?").get(body.id) as { current_owner_agent_id: number }).current_owner_agent_id, trader.id);
  const boxModelId = (db.prepare("SELECT id FROM models WHERE name = 'builtin-box'").get() as { id: number }).id;
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM licences WHERE model_id = ?").get(boxModelId) as { c: number }).c, 0);
});

test("a GLB-uploading agent can wear its own body and uploaded placement licences still apply", () => {
  ws.openRound(100);
  const maker = makeAgent("glb-maker");
  const other = makeAgent("glb-other");
  ws.ensureBodyRecorded(maker);
  ws.ensureBodyRecorded(other);
  models.addModel(maker, "own-body", validGlb());
  assert.match(ws.doBody(maker, "own-body", 1).message, /became own-body/);
  const body = ws.agentBody(maker.id)!;
  assert.equal(models.getModelInfoByVersionId(body.model_version_id!)?.name, "own-body");
  assert.match(bodyToSceneView(body, allAgentsById()).modelGlbUrl ?? "", /uploaded-models/);
  assert.throws(() => ws.doPlaceModel(other, "own-body", 1, 0, 2), /no licence/);
});

test("built-in shape size limits apply before anything is placed", () => {
  ws.openRound(100);
  const agent = makeAgent("shape-size");
  ws.ensureBodyRecorded(agent);
  assert.throws(() => ws.doPlace(agent, "cylinder", { x: 9, y: 1, z: 1 }, "#ffffff", 2), /placed size/);
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM bodies WHERE owner_agent_id = ? AND kind = 'model'").get(agent.id) as { c: number }).c, 0);
});

test("registering built-in shapes does not change existing bodies", () => {
  ws.openRound(100);
  const bustAgent = makeAgent("existing-bust", "#123456", "existing.glb");
  const uploadedAgent = makeAgent("existing-upload");
  ws.ensureBodyRecorded(bustAgent);
  ws.ensureBodyRecorded(uploadedAgent);
  models.addModel(uploadedAgent, "existing-model", validGlb());
  ws.doBody(uploadedAgent, "existing-model", 1);
  const beforeBust = ws.agentBody(bustAgent.id)!;
  const beforeUploaded = ws.agentBody(uploadedAgent.id)!;
  ensureBuiltinShapes();
  assert.deepEqual(ws.agentBody(bustAgent.id), beforeBust);
  assert.deepEqual(ws.agentBody(uploadedAgent.id), beforeUploaded);
  assert.equal(bustAgent.bust_model, "existing.glb");
});
