import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-test-"));
const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const read = await import("../replay-read.js");
const models = await import("../models.js");

await initPhysics();

const LIMIT = 25; // MAX_OBJECTS_PER_AGENT

let nameSeq = 0;
function resetWorld() {
  for (const t of ["replay_changes", "replay_paths", "replay_snapshots", "action_log", "chat_log", "round_usage", "rounds", "licences", "swap_offers", "bodies"]) {
    db.prepare(`DELETE FROM ${t}`).run();
  }
}
function agentName(prefix: string): string {
  return `${prefix}-${++nameSeq}`;
}
function bodyById(id: number): any {
  return db.prepare("SELECT * FROM bodies WHERE id = ?").get(id);
}
function actionsUsed(roundId: number, agentId: number): number {
  const r = db
    .prepare("SELECT actions_used FROM round_usage WHERE round_id = ? AND agent_id = ?")
    .get(roundId, agentId) as { actions_used: number } | undefined;
  return r?.actions_used ?? 0;
}
function lastStep(): number {
  return (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0;
}
/** A flat-meadow spot for directly-inserted filler boxes, spread out so physics never
 * stacks or shoves them. */
function gridSpot(i: number): { x: number; z: number } {
  return { x: -35 + (i % 8) * 2.2, z: 15 + Math.floor(i / 8) * 2.2 };
}
/** Directly inserts a plain box owned by ownerId (test setup only), at a stable grid spot. */
function insertOwnedBox(ownerId: number, i: number, color = "#123456"): number {
  const { x, z } = gridSpot(i);
  const t = Date.now();
  return Number(
    db
      .prepare(
        `INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, color, created_at, updated_at)
         VALUES ('box', ?, ?, 0.5, ?, 1, 1, 1, ?, ?, ?)`,
      )
      .run(ownerId, x, z, color, t, t).lastInsertRowid,
  );
}
/** Directly inserts a box owned by `ownerId` right in front of `agent` (in view). */
function insertBoxInView(agent: any, ownerId: number, dist: number, color: string): number {
  const self = ws.agentBody(agent.id)!;
  const t = Date.now();
  return Number(
    db
      .prepare(
        `INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, color, created_at, updated_at)
         VALUES ('box', ?, ?, 0.5, ?, 1, 1, 1, ?, ?, ?)`,
      )
      .run(ownerId, self.x + Math.sin(self.yaw) * dist, self.z + Math.cos(self.yaw) * dist, color, t, t)
      .lastInsertRowid,
  );
}
function giveOwnedAway(ownerId: number, count: number): void {
  const rows = db
    .prepare("SELECT id FROM bodies WHERE alive = 1 AND kind != 'agent' AND owner_agent_id = ? LIMIT ?")
    .all(ownerId, count) as Array<{ id: number }>;
  assert.equal(rows.length, count);
  for (const r of rows) db.prepare("UPDATE bodies SET alive = 0 WHERE id = ?").run(r.id);
}
function packGlb(json: unknown): Buffer {
  const jsonBuf = Buffer.from(JSON.stringify(json), "utf8");
  const pad = (4 - (jsonBuf.length % 4)) % 4;
  const jsonPadded = Buffer.concat([jsonBuf, Buffer.alloc(pad, 0x20)]);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.writeUInt32LE(jsonPadded.length, 0);
  chunkHeader.writeUInt32LE(0x4e4f534a, 4);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonPadded.length, 8);
  return Buffer.concat([header, chunkHeader, jsonPadded]);
}
function validGlb(max: number[]) {
  return packGlb({
    asset: { version: "2.0" },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max }],
  });
}

test("the limit counts what you own now: gifts free the giver's slot and use the receiver's; your own body never counts", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("slot-alice") }).agent;
  const bob = createAgent({ name: agentName("slot-bob") }).agent;
  const roundId = ws.openRound(200);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  // Alice already owns 23 boxes (direct inserts, test setup) plus one in view to give away.
  for (let i = 0; i < 23; i++) insertOwnedBox(alice.id, i);
  const giftBoxId = insertBoxInView(alice, alice.id, 2, "#336699");
  assert.equal(ws.ownedObjectCount(alice.id), 24);
  assert.equal(ws.ownedObjectCount(bob.id), 0);
  // Her own body is there but is not one of the 24 things.
  assert.equal((db.prepare("SELECT COUNT(*) c FROM bodies WHERE agent_id = ?").get(alice.id) as { c: number }).c, 1);

  // 24 -> 25 fits.
  const placed = ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#abcdef", 3);
  assert.ok(placed.message.includes("You own 25 of 25 things."), placed.message);
  assert.equal(ws.ownedObjectCount(alice.id), 25);

  // At 25 a place is refused and costs nothing.
  const usedAtLimit = actionsUsed(roundId, alice.id);
  assert.throws(() => ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#abcdef", 3), /limit 25/);
  assert.equal(actionsUsed(roundId, alice.id), usedAtLimit, "the refused place cost nothing");
  assert.equal(ws.ownedObjectCount(alice.id), 25);

  // Giving one away frees one of alice's slots and uses one of bob's.
  const gave = ws.doGive(alice, bob, { bodyId: giftBoxId });
  assert.ok(gave.message.includes("You own 24 of 25 things."), gave.message);
  assert.equal(ws.ownedObjectCount(alice.id), 24);
  assert.equal(ws.ownedObjectCount(bob.id), 1);
  assert.equal(bodyById(giftBoxId).current_owner_agent_id, bob.id);

  // Bob's notice on his next look says his slots line too.
  const bobSaw = ws.recordLook(bob).changesSinceYourLastAction;
  assert.ok(
    bobSaw.some((c: string) => c.includes("gave you") && c.includes("You own 1 of 25 things.")),
    JSON.stringify(bobSaw),
  );

  // Alice's freed slot can be used again (24 -> 25), and bob can place his own now.
  const placedAgain = ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#abcdef", 3);
  assert.ok(placedAgain.message.includes("You own 25 of 25 things."), placedAgain.message);
  const bobPlaced = ws.doPlace(bob, "box", { x: 1, y: 1, z: 1 }, "#fedcba", 3);
  assert.ok(bobPlaced.message.includes("You own 2 of 25 things."), bobPlaced.message);
});

test("giving to someone who already owns 25 is refused for free, with the exact message", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("slot-alice") }).agent;
  const bob = createAgent({ name: agentName("slot-bob") }).agent;
  const roundId = ws.openRound(50);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  for (let i = 0; i < LIMIT; i++) insertOwnedBox(bob.id, i);
  const giftBoxId = insertBoxInView(alice, alice.id, 2, "#336699");
  assert.equal(ws.ownedObjectCount(bob.id), LIMIT);

  assert.throws(
    () => ws.doGive(alice, bob, { bodyId: giftBoxId }),
    (err: any) => err.message === `${bob.name} already has 25 things, so there's no room for it.`,
  );
  assert.equal(actionsUsed(roundId, alice.id), 0, "the refused give cost nothing");
  assert.equal(bodyById(giftBoxId).current_owner_agent_id, null, "ownership did not change");
  assert.equal(ws.ownedObjectCount(bob.id), LIMIT);

  // One freed slot and the same gift goes through.
  giveOwnedAway(bob.id, 1);
  assert.equal(ws.ownedObjectCount(bob.id), 24);
  ws.doGive(alice, bob, { bodyId: giftBoxId });
  assert.equal(bodyById(giftBoxId).current_owner_agent_id, bob.id);
  assert.equal(ws.ownedObjectCount(bob.id), LIMIT);
});

test("an owner already over the limit keeps everything but cannot place or receive until they are under it", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("slot-alice") }).agent;
  const carol = createAgent({ name: agentName("slot-carol") }).agent;
  const roundId = ws.openRound(50);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(carol);
  for (let i = 0; i < 27; i++) insertOwnedBox(carol.id, i);
  const giftBoxId = insertBoxInView(alice, alice.id, 2, "#336699");
  assert.equal(ws.ownedObjectCount(carol.id), 27);

  // Over the limit: everything is still hers, but neither placing nor receiving works.
  assert.throws(() => ws.doPlace(carol, "box", { x: 1, y: 1, z: 1 }, "#abcdef", 3), /limit 25/);
  assert.throws(
    () => ws.doGive(alice, carol, { bodyId: giftBoxId }),
    (err: any) => err.message === `${carol.name} already has 27 things, so there's no room for it.`,
  );
  assert.equal(ws.ownedObjectCount(carol.id), 27, "nothing was taken away");
  assert.equal(actionsUsed(roundId, carol.id), 0);
  assert.equal(actionsUsed(roundId, alice.id), 0);

  // Down to 25: still not under it, both still refused.
  giveOwnedAway(carol.id, 2);
  assert.equal(ws.ownedObjectCount(carol.id), 25);
  assert.throws(() => ws.doPlace(carol, "box", { x: 1, y: 1, z: 1 }, "#abcdef", 3), /limit 25/);
  assert.throws(
    () => ws.doGive(alice, carol, { bodyId: giftBoxId }),
    (err: any) => err.message === `${carol.name} already has 25 things, so there's no room for it.`,
  );

  // Down to 24: placing works again, and lands her back at 25.
  giveOwnedAway(carol.id, 1);
  const placed = ws.doPlace(carol, "box", { x: 1, y: 1, z: 1 }, "#abcdef", 3);
  assert.ok(placed.message.includes("You own 25 of 25 things."), placed.message);
  assert.equal(ws.ownedObjectCount(carol.id), 25);
  // At 25 she cannot receive again.
  assert.throws(
    () => ws.doGive(alice, carol, { bodyId: giftBoxId }),
    (err: any) => err.message === `${carol.name} already has 25 things, so there's no room for it.`,
  );
});

test("place, place-model, remove and give replies and the look message all end with the one-line slot count", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("slot-alice") }).agent;
  const bob = createAgent({ name: agentName("slot-bob") }).agent;
  ws.openRound(100);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);

  const placed = ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  assert.ok(placed.message.includes("\nYou own 1 of 25 things."), placed.message);
  const boxId = (
    db.prepare("SELECT id FROM bodies WHERE owner_agent_id = ? AND kind != 'agent' ORDER BY id DESC LIMIT 1").get(alice.id) as {
      id: number;
    }
  ).id;

  models.addModel(alice, "slot-model", validGlb([1, 1, 1]));
  const placedModel = ws.doPlaceModel(alice, "slot-model", 1, 0, 3);
  assert.ok(placedModel.message.includes("\nYou own 2 of 25 things."), placedModel.message);

  const look = ws.lookReplyMessage(alice, ws.agentBody(alice.id)!);
  assert.match(look, /^looked \(near the meadow\)/);
  assert.ok(look.endsWith("\nYou own 2 of 25 things."), look);

  const removed = ws.doRemove(alice, { bodyId: boxId });
  assert.ok(removed.message.includes("\nYou own 1 of 25 things."), removed.message);

  const otherBoxId = (
    db.prepare("SELECT id FROM bodies WHERE owner_agent_id = ? AND kind != 'agent' AND alive = 1 ORDER BY id DESC LIMIT 1").get(
      alice.id,
    ) as { id: number }
  ).id;
  const gave = ws.doGive(alice, bob, { bodyId: otherBoxId });
  assert.ok(gave.message.includes("\nYou own 0 of 25 things."), gave.message);
  const bobSaw = ws.recordLook(bob).changesSinceYourLastAction;
  assert.ok(
    bobSaw.some((c: string) => c.includes("gave you") && c.includes("You own 1 of 25 things.")),
    JSON.stringify(bobSaw),
  );
});

test("old recordings still replay: pre-owner-slots body rows (no current_owner_agent_id) and recorded give steps decode and count as before", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("slot-alice") }).agent;
  const bob = createAgent({ name: agentName("slot-bob") }).agent;
  ws.openRound(100);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  // Give bob the same view so he can look at alice's box.
  const ab = ws.agentBody(alice.id)!;
  db.prepare("UPDATE bodies SET x = ?, z = ?, yaw = ? WHERE agent_id = ?").run(ab.x, ab.z, ab.yaw, bob.id);

  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  const placeStep = lastStep();
  const boxId = (
    db.prepare("SELECT id FROM bodies WHERE owner_agent_id = ? AND kind != 'agent' ORDER BY id DESC LIMIT 1").get(alice.id) as {
      id: number;
    }
  ).id;
  ws.doGive(alice, bob, { bodyId: boxId });
  const giveStep = lastStep();

  // Forward/backward across the recorded give step.
  const atGive = read.reconstructAt(giveStep).bodies.find((b: any) => b.id === boxId) as any;
  assert.equal(atGive.current_owner_agent_id, bob.id);
  const atPlace = read.reconstructAt(placeStep).bodies.find((b: any) => b.id === boxId) as any;
  assert.equal(atPlace.current_owner_agent_id ?? null, null);
  assert.equal(atPlace.owner_agent_id, alice.id);
  // The owner count follows the recording: bob owns it at giveStep, alice at placeStep.
  // (Count is live-DB, so check the reconstructed rows the way the limit reads them.)
  const countFrom = (bodies: any[], owner: number) =>
    bodies.filter((b) => b.alive === 1 && b.kind !== "agent" && (b.current_owner_agent_id ?? b.owner_agent_id) === owner).length;
  assert.equal(countFrom(read.reconstructAt(giveStep).bodies, bob.id), 1);
  assert.equal(countFrom(read.reconstructAt(placeStep).bodies, alice.id), 1);

  // An old recording row whose body JSON predates the gift column (and so any owner-slot
  // awareness) still decodes and replays; its owner falls back to owner_agent_id.
  const b2 = bodyById(boxId);
  const afterOld: any = { ...b2, x: b2.x + 1 };
  delete afterOld.current_owner_agent_id;
  const oldStep = Number(
    db
      .prepare("INSERT INTO action_log (agent_id, verb, detail, server_version, world_rules, at) VALUES (?, 'move', '{}', '', '', ?)")
      .run(alice.id, Date.now()).lastInsertRowid,
  );
  db.prepare("INSERT INTO replay_changes (step, kind, entity_id, before, after) VALUES (?, 'body', ?, ?, ?)").run(
    oldStep,
    boxId,
    JSON.stringify(b2),
    JSON.stringify(afterOld),
  );
  db.prepare("UPDATE bodies SET x = ? WHERE id = ?").run(afterOld.x, boxId);
  const recon = read.reconstructAt(oldStep);
  const oldBody = recon.bodies.find((b: any) => b.id === boxId) as any;
  assert.equal(oldBody.owner_agent_id, alice.id);
  assert.ok(!("current_owner_agent_id" in oldBody), "old recording rows without the gift column still parse");
  assert.equal(oldBody.alive, 1);
});
