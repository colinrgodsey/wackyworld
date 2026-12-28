import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Feature-meeting checks for the combined release/remove-gifts-edge branch:
// remove + give + edge-fall + picture-pitch, all at once.
process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-test-"));
const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const read = await import("../replay-read.js");
const terrain = await import("../terrain.js");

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
function latestPlacedId(agentId: number): number {
  const r = db
    .prepare("SELECT id FROM bodies WHERE owner_agent_id = ? AND kind != 'agent' ORDER BY id DESC LIMIT 1")
    .get(agentId) as { id: number };
  return r.id;
}
function alignTo(agent: any, other: any) {
  const ob = ws.agentBody(other.id)!;
  db.prepare("UPDATE bodies SET x = ?, z = ?, yaw = ? WHERE id = ?").run(ob.x, ob.z, ob.yaw, ws.agentBody(agent.id)!.id);
}

test("gifting or removing the bottom of a stack: the gift keeps the stack, the new owner's removal settles it", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("rel-alice") }).agent;
  const bob = createAgent({ name: agentName("rel-bob") }).agent;
  ws.openRound(50);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  alignTo(bob, alice);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#112233", 2); // bottom
  const bottomId = latestPlacedId(alice.id);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#445566", 2); // top, stacked on the bottom
  const topId = latestPlacedId(alice.id);
  const topBefore = bodyById(topId).y;
  assert.ok(topBefore > bodyById(bottomId).y + 0.5, "the top rests on the bottom");

  // Gift the bottom to bob: ownership changes, the stack does not move.
  ws.doGive(alice, bob, { bodyId: bottomId });
  assert.equal(bodyById(bottomId).current_owner_agent_id, bob.id);
  assert.equal(bodyById(topId).y, topBefore, "gifting the bottom does not make the top fall");
  const giveStep = lastStep();
  const giveChange = db
    .prepare("SELECT after FROM replay_changes WHERE step = ? AND kind = 'body' AND entity_id = ?")
    .get(giveStep, bottomId) as any;
  assert.equal(JSON.parse(giveChange.after).current_owner_agent_id, bob.id, "the gift is recorded");

  // The new owner removes the bottom: the top settles and that is recorded too.
  ws.doRemove(bob, { bodyId: bottomId });
  const removeStep = lastStep();
  assert.ok(bodyById(topId).y < topBefore - 0.5, "the top falls when the new owner removes the bottom");
  const topChange = db
    .prepare("SELECT after FROM replay_changes WHERE step = ? AND kind = 'body' AND entity_id = ?")
    .get(removeStep, topId) as any;
  assert.ok(topChange, "the settling movement is recorded at the remove step");
  assert.equal(JSON.parse(topChange.after).alive, 1);
});

test("a gifted object falling off the edge tells the new owner", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("rel-alice") }).agent;
  const bob = createAgent({ name: agentName("rel-bob") }).agent;
  ws.openRound(80);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#22ff22", 2);
  const boxId = latestPlacedId(alice.id);
  ws.doGive(alice, bob, { bodyId: boxId });
  assert.equal(bodyById(boxId).current_owner_agent_id, bob.id, "bob is the current owner after the gift");

  // Test setup only: start the box right by the +z edge, then the original owner (a bystander
  // now) pushes it off. The new owner is told on their next look.
  const r = terrain.islandRadiusAt(Math.PI / 2) - 1.2;
  db.prepare("UPDATE bodies SET x = 0, y = ?, z = ? WHERE id = ?").run(terrain.terrainHeightAt(0, r) + 1, r, boxId);
  // a push reaches 6m: stand alice right beside the box (test setup only)
  db.prepare("UPDATE bodies SET x = 0, z = ?, yaw = 0 WHERE agent_id = ?").run(r - 3, alice.id);
  db.prepare("UPDATE bodies SET yaw = 0 WHERE agent_id = ?").run(alice.id); // forward = +z, outward
  let fell = false;
  let aliceSaw: string[] = [];
  for (let i = 0; i < 8 && !fell; i++) {
    const res = ws.doPush(alice, boxId, "forward", 8);
    aliceSaw = res.changesSinceYourLastAction ?? [];
    fell = bodyById(boxId).alive === 0;
  }
  assert.ok(fell, "the gifted box should have gone over the edge");
  assert.ok(
    aliceSaw.some((c: string) => c.includes(`something placed by ${bob.name} fell off the edge`)),
    `the bystander sees the generic line naming the current owner: ${JSON.stringify(aliceSaw)}`,
  );

  const row = db
    .prepare("SELECT id, detail FROM action_log WHERE verb = 'fell-off-edge' AND detail LIKE ? ORDER BY id DESC LIMIT 1")
    .get(`%"bodyId":${boxId}%`) as { id: number; detail: string };
  const detail = JSON.parse(row.detail);
  assert.equal(detail.ownerAgentId, bob.id, "the fall notice names the CURRENT owner after the gift");
  assert.equal(detail.kind, "box");

  // The new owner is told on their next look: the change reads as theirs.
  const { changesSinceYourLastAction: bobSaw } = ws.recordLook(bob);
  assert.ok(
    bobSaw.some((c: string) => c.includes(`${alice.name} pushed your box off the edge and it's gone`)),
    `the new owner should be told it was theirs, and who pushed it: ${JSON.stringify(bobSaw)}`,
  );

  // Gone from the world, still in the replay history on both sides of the fall step.
  const aliveBefore = read.reconstructAt(row.id - 1).bodies.find((b: any) => b.id === boxId)!.alive;
  const aliveAfter = read.reconstructAt(row.id).bodies.find((b: any) => b.id === boxId)!.alive;
  assert.equal(aliveBefore, 1, "alive the step before it fell");
  assert.equal(aliveAfter, 0, "gone on the step it fell");
});

test("look lines keep numbering, own/now markers and the picture-pitch height/stack text", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("rel-alice") }).agent;
  const bob = createAgent({ name: agentName("rel-bob") }).agent;
  ws.openRound(50);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  alignTo(bob, alice);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  const bottomId = latestPlacedId(alice.id);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#445566", 2);
  latestPlacedId(alice.id); // top
  ws.doGive(alice, bob, { bodyId: bottomId });

  const lines = ws.lookWordList(alice);
  lines.forEach((l, i) => assert.ok(l.startsWith(`${i + 1}. `), l));
  const topLine = lines.find((l) => /^\d+\. #\d+ a #445566 box/.test(l))!;
  assert.ok(topLine.includes("on top of"), topLine);
  // match the bottom box's own line, not the top line's "on top of a #112233 box" text
  const bottomLine = lines.find((l) => /^\d+\. #\d+ a #112233 box/.test(l))!;
  assert.ok(bottomLine.includes("now"), bottomLine);
  assert.ok(!bottomLine.includes("(yours)"), bottomLine);
  const bobBottom = ws.lookWordList(bob).find((l) => /^\d+\. #\d+ a #112233 box/.test(l))!;
  assert.ok(bobBottom.includes("(yours)"), bobBottom);
});
