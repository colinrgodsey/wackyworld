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

let nameSeq = 0;
function resetWorld() {
  for (const t of ["replay_changes", "replay_paths", "replay_snapshots", "action_log", "chat_log", "round_usage", "rounds", "licences", "swap_offers", "bodies"]) {
    db.prepare(`DELETE FROM ${t}`).run();
  }
}
function agentName(prefix: string): string {
  return `${prefix}-${++nameSeq}`;
}
function lastStep(): number {
  return (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0;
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
function latestPlacedId(agentId: number): number {
  const r = db
    .prepare("SELECT id FROM bodies WHERE owner_agent_id = ? AND kind != 'agent' ORDER BY id DESC LIMIT 1")
    .get(agentId) as { id: number };
  return r.id;
}
function insertBoxInView(agent: any, ownerId: number, dist: number, color: string, behind = false): number {
  const self = ws.agentBody(agent.id)!;
  const sign = behind ? -1 : 1;
  const t = Date.now();
  return Number(
    db
      .prepare(
        `INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, color, created_at, updated_at)
         VALUES ('box', ?, ?, 0.5, ?, 1, 1, 1, ?, ?, ?)`,
      )
      .run(ownerId, self.x + sign * Math.sin(self.yaw) * dist, self.z + sign * Math.cos(self.yaw) * dist, color, t, t)
      .lastInsertRowid,
  );
}
/** Puts `agent`'s body at `other`'s position and heading so they share a view cone. */
function alignTo(agent: any, other: any) {
  const ob = ws.agentBody(other.id)!;
  db.prepare("UPDATE bodies SET x = ?, z = ?, yaw = ? WHERE id = ?").run(ob.x, ob.z, ob.yaw, ws.agentBody(agent.id)!.id);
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

test("give transfers ownership: the new owner can remove or give on, the old owner cannot", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("give-alice") }).agent;
  const bob = createAgent({ name: agentName("give-bob") }).agent;
  const carol = createAgent({ name: agentName("give-carol") }).agent;
  const roundId = ws.openRound(50);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  ws.ensureBodyRecorded(carol);
  alignTo(bob, alice);
  alignTo(carol, alice);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  const boxId = latestPlacedId(alice.id);

  ws.doGive(alice, bob, { bodyId: boxId });
  assert.equal(bodyById(boxId).current_owner_agent_id, bob.id, "the gift records the new owner");
  assert.equal(actionsUsed(roundId, alice.id), 2, "place + give cost two actions");

  // The old owner can no longer remove or give on; both refusals name the current owner.
  assert.throws(
    () => ws.doRemove(alice, { bodyId: boxId }),
    (err: any) => err.message.includes(`now ${bob.name}'s`) && err.message.includes(`Only ${bob.name} can remove it`),
  );
  assert.throws(
    () => ws.doGive(alice, carol, { bodyId: boxId }),
    (err: any) => err.message.includes(`now ${bob.name}'s`) && err.message.includes(`Only ${bob.name} can give it`),
  );
  assert.equal(actionsUsed(roundId, alice.id), 2, "the old owner's refused attempts cost nothing");

  // The new owner can give it on, and then the new-new owner can remove it.
  ws.doGive(bob, carol, { bodyId: boxId });
  assert.equal(bodyById(boxId).current_owner_agent_id, carol.id);
  assert.throws(() => ws.doRemove(bob, { bodyId: boxId }), /Only .* can remove it/);
  ws.doRemove(carol, { bodyId: boxId });
  assert.equal(bodyById(boxId).alive, 0, "the current owner can remove after the transfer chain");
});

test("give works by nearest in view and by look number, costing one action each", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("give-alice") }).agent;
  const bob = createAgent({ name: agentName("give-bob") }).agent;
  const roundId = ws.openRound(50);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  const nearId = insertBoxInView(alice, alice.id, 2, "#112233");
  const farId = insertBoxInView(alice, alice.id, 4, "#445566");
  const lines = ws.lookWordList(alice);
  const farIdx = lines.findIndex((l) => l.includes("#445566"));
  assert.ok(farIdx >= 0, JSON.stringify(lines));
  // No argument first: the nearest placement is alice's near box.
  ws.doGive(alice, bob, {});
  assert.equal(bodyById(nearId).current_owner_agent_id, bob.id, "no argument gives the nearest in view");
  assert.equal(bodyById(farId).current_owner_agent_id, null);
  // Look number form: the farther box is still alice's.
  ws.doGive(alice, bob, { number: farIdx + 1 });
  assert.equal(bodyById(farId).current_owner_agent_id, bob.id, "a look number gives that entry");
  assert.equal(actionsUsed(roundId, alice.id), 2, "two successful gifts cost two actions");
});

test("look labels show maker, original placer and current owner, and (yours) follows the owner", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("give-alice") }).agent;
  const bob = createAgent({ name: agentName("give-bob") }).agent;
  const maker = createAgent({ name: agentName("give-maker") }).agent;
  ws.openRound(50);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  alignTo(bob, alice);
  const v1 = models.addModel(maker, agentName("give-model"), validGlb([1, 1, 1]));
  const self = ws.agentBody(alice.id)!;
  const t = Date.now();
  const modelBodyId = Number(
    db
      .prepare(
        `INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, model_version_id, color, created_at, updated_at)
         VALUES ('model', ?, ?, 0.5, ?, 1, 1, 1, ?, '#cccccc', ?, ?)`,
      )
      .run(alice.id, self.x + Math.sin(self.yaw) * 2, self.z + Math.cos(self.yaw) * 2, v1.version.id, t, t).lastInsertRowid,
  );

  const before = ws.lookWordList(alice).find((l) => l.includes(v1.model.name))!;
  assert.ok(before.includes("(yours)"), before);
  assert.ok(!before.includes("now "), before);

  ws.doGive(alice, bob, { bodyId: modelBodyId });
  const aliceLine = ws.lookWordList(alice).find((l) => l.includes(v1.model.name))!;
  assert.ok(aliceLine.includes(`made by ${maker.name}`), aliceLine);
  assert.ok(aliceLine.includes(`placed by ${alice.name}`), aliceLine);
  assert.ok(aliceLine.includes(`now ${bob.name}'s`), aliceLine);
  assert.ok(!aliceLine.includes("(yours)"), aliceLine);
  const bobLine = ws.lookWordList(bob).find((l) => l.includes(v1.model.name))!;
  assert.ok(bobLine.includes(`now ${bob.name}'s`), bobLine);
  assert.ok(bobLine.includes("(yours)"), bobLine);
});

test("give refuses self, observers, agent bodies, world scenery and out-of-view objects for free", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("give-alice") }).agent;
  const bob = createAgent({ name: agentName("give-bob") }).agent;
  const roundId = ws.openRound(50);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  const observerId = Number(
    db
      .prepare("INSERT INTO agents (name, token_hash, is_observer, color, created_at) VALUES (?, ?, 1, '#888888', ?)")
      .run(agentName("give-observer"), `observer-hash-${Date.now()}-${Math.random()}`, Date.now()).lastInsertRowid,
  );
  const observer = db.prepare("SELECT * FROM agents WHERE id = ?").get(observerId) as any;
  const self = ws.agentBody(alice.id)!;
  const boxId = insertBoxInView(alice, alice.id, 2, "#112233");
  const behindId = insertBoxInView(alice, alice.id, 3, "#445566", true);
  const t = Date.now();
  const treeId = Number(
    db
      .prepare(
        `INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, color, created_at, updated_at)
         VALUES ('tree', NULL, ?, 0.5, ?, 1, 1, 1, '#228822', ?, ?)`,
      )
      .run(self.x + Math.sin(self.yaw) * 2, self.z + Math.cos(self.yaw) * 2, t, t).lastInsertRowid,
  );

  assert.throws(() => ws.doGive(alice, alice, { bodyId: boxId }), /already own it/);
  assert.throws(() => ws.doGive(alice, observer, { bodyId: boxId }), /observer/);
  assert.throws(() => ws.doGive(alice, bob, { bodyId: self.id }), /agent's body/);
  assert.throws(() => ws.doGive(alice, bob, { bodyId: treeId }), /world itself/);
  assert.throws(() => ws.doGive(alice, bob, { bodyId: behindId }), /not in view/);
  // Another agent cannot give away something they do not own (e.g. while it is being carried).
  assert.throws(() => ws.doGive(bob, alice, { bodyId: boxId }), new RegExp(`Only ${alice.name} can give it`));
  assert.equal(actionsUsed(roundId, alice.id), 0, "no charge for any of these refusals");
  assert.equal(actionsUsed(roundId, bob.id), 0);
  assert.equal(bodyById(boxId).current_owner_agent_id, null);
});

test("the receiver gets a 'gave you' notice on their next turn", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("give-alice") }).agent;
  const bob = createAgent({ name: agentName("give-bob") }).agent;
  ws.openRound(50);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  const boxId = latestPlacedId(alice.id);
  ws.doGive(alice, bob, { bodyId: boxId });

  const bobChanges = ws.recordLook(bob).changesSinceYourLastAction;
  assert.ok(bobChanges.some((c: string) => c.includes("gave you")), JSON.stringify(bobChanges));
  const aliceChanges = ws.recordLook(alice).changesSinceYourLastAction;
  assert.ok(!aliceChanges.some((c: string) => c.includes("gave you")), JSON.stringify(aliceChanges));
});

test("a gift is a recorded step: replay shows the new owner forwards and the old owner backwards; old recordings still replay", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("give-alice") }).agent;
  const bob = createAgent({ name: agentName("give-bob") }).agent;
  ws.openRound(50);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  alignTo(bob, alice);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  const placeStep = lastStep();
  const boxId = latestPlacedId(alice.id);
  ws.doGive(alice, bob, { bodyId: boxId });
  const giveStep = lastStep();

  const atPlace = read.reconstructAt(placeStep);
  const beforeBody = atPlace.bodies.find((b: any) => b.id === boxId) as any;
  assert.equal(beforeBody.owner_agent_id, alice.id);
  assert.equal(beforeBody.current_owner_agent_id ?? null, null, "before the gift there is no new owner");
  const atGive = read.reconstructAt(giveStep);
  const givenBody = atGive.bodies.find((b: any) => b.id === boxId) as any;
  assert.equal(givenBody.current_owner_agent_id, bob.id, "at the gift step the new owner is recorded");
  const backwards = read.reconstructAt(placeStep);
  assert.equal((backwards.bodies.find((b: any) => b.id === boxId) as any).current_owner_agent_id ?? null, null, "playing backwards restores the old owner");
  const history = read.bodyHistory(boxId);
  const giveEntry = history.find((h) => h.verb === "give");
  assert.ok(giveEntry && giveEntry.step === giveStep, "bodyHistory lists the gift step");
  assert.equal((giveEntry!.after as any).current_owner_agent_id, bob.id);

  // The new owner can remove it; replay shows gift then removal going forward.
  ws.doRemove(bob, { bodyId: boxId });
  const removeStep = lastStep();
  const atRemove = read.reconstructAt(removeStep);
  const removedBody = atRemove.bodies.find((b: any) => b.id === boxId) as any;
  assert.equal(removedBody.alive, 0);
  assert.equal(removedBody.current_owner_agent_id, bob.id);
  const atGiveAgain = read.reconstructAt(giveStep);
  assert.equal((atGiveAgain.bodies.find((b: any) => b.id === boxId) as any).alive, 1, "forward: alive at the gift step");

  // Old recordings: a body change row whose JSON predates the gift column still replays.
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#445566", 2);
  const oldBoxId = latestPlacedId(alice.id);
  const b2 = bodyById(oldBoxId);
  const afterOld: any = { ...b2, x: b2.x + 1 };
  delete afterOld.current_owner_agent_id;
  const oldStep = Number(
    db
      .prepare("INSERT INTO action_log (agent_id, verb, detail, server_version, world_rules, at) VALUES (?, 'move', '{}', '', '', ?)")
      .run(alice.id, Date.now()).lastInsertRowid,
  );
  db
    .prepare("INSERT INTO replay_changes (step, kind, entity_id, before, after) VALUES (?, 'body', ?, ?, ?)")
    .run(oldStep, oldBoxId, JSON.stringify(b2), JSON.stringify(afterOld));
  db.prepare("UPDATE bodies SET x = ? WHERE id = ?").run(afterOld.x, oldBoxId);
  const recon = read.reconstructAt(oldStep);
  const oldBody = recon.bodies.find((b: any) => b.id === oldBoxId) as any;
  assert.equal(oldBody.owner_agent_id, alice.id, "old recording: original placer intact");
  assert.equal(oldBody.alive, 1);
  assert.ok(!("current_owner_agent_id" in oldBody), "old recording rows without the gift column still parse");
});
