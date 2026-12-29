import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Same isolated in-memory world setup as world-state.test.ts / replay-read.test.ts.
process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-test-"));
const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const read = await import("../replay-read.js");

await initPhysics();

let nameSeq = 0;
function resetWorld() {
  // Fresh world per test so look numbering and "nearest in view" are deterministic.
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
/** Inserts a body directly (test fixture) at `dist` metres along the agent's look direction. */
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
      .run(
        ownerId,
        self.x + sign * Math.sin(self.yaw) * dist,
        self.z + sign * Math.cos(self.yaw) * dist,
        color,
        t,
        t,
      ).lastInsertRowid,
  );
}

test("look lists numbered entries and marks your own placements (yours)", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("rm-alice-look") }).agent;
  const bob = createAgent({ name: agentName("rm-bob-look") }).agent;
  ws.openRound(20);
  ws.ensureBodyRecorded(alice);
  insertBoxInView(alice, alice.id, 2, "#112233");
  insertBoxInView(alice, bob.id, 4, "#445566");
  const lines = ws.lookWordList(alice);
  assert.ok(lines.length >= 2, JSON.stringify(lines));
  lines.forEach((l, i) => assert.ok(l.startsWith(`${i + 1}. `), `entry ${i} should be numbered: ${l}`));
  const ownLine = lines.find((l) => l.includes("#112233"))!;
  const otherLine = lines.find((l) => l.includes("#445566"))!;
  assert.ok(ownLine.includes("(yours)"), ownLine);
  assert.ok(!otherLine.includes("(yours)"), otherLine);
});

test("remove works by look number and by nearest in view, costing one action each", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("rm-alice-num") }).agent;
  const roundId = ws.openRound(20);
  ws.ensureBodyRecorded(alice);
  const nearId = insertBoxInView(alice, alice.id, 2, "#112233");
  const farId = insertBoxInView(alice, alice.id, 4, "#445566");
  const lines = ws.lookWordList(alice);
  const nearIdx = lines.findIndex((l) => l.includes("#112233"));
  const farIdx = lines.findIndex((l) => l.includes("#445566"));
  assert.ok(nearIdx >= 0 && farIdx >= 0, JSON.stringify(lines));
  assert.ok(nearIdx < farIdx, "the nearer box is listed first");
  ws.doRemove(alice, { number: nearIdx + 1 });
  assert.equal(bodyById(nearId).alive, 0, "the numbered near box is gone");
  assert.equal(bodyById(farId).alive, 1, "the farther box remains");
  ws.doRemove(alice, {});
  assert.equal(bodyById(farId).alive, 0, "no argument removes the nearest remaining placement");
  assert.equal(actionsUsed(roundId, alice.id), 2, "two successful removals cost two actions");
  assert.equal(
    (db.prepare("SELECT COUNT(*) c FROM action_log WHERE verb = 'remove'").get() as { c: number }).c,
    2,
    "each removal is its own recorded step",
  );
});

test("someone else's object is refused for free with the placer's name and a chat suggestion", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("rm-alice-own") }).agent;
  const bob = createAgent({ name: agentName("rm-bob-other") }).agent;
  const roundId = ws.openRound(20);
  ws.ensureBodyRecorded(alice);
  const boxId = insertBoxInView(alice, alice.id, 2, "#112233");
  assert.throws(
    () => ws.doRemove(bob, { bodyId: boxId }),
    (err: any) => {
      assert.ok(err instanceof ws.ActionError);
      assert.ok(err.message.includes(`placed by ${alice.name}`), err.message);
      assert.ok(err.message.includes(`Only ${alice.name} can remove it`), err.message);
      assert.ok(err.message.includes("ask them in chat"), err.message);
      return true;
    },
  );
  assert.equal(actionsUsed(roundId, bob.id), 0, "a refused removal costs nothing");
  assert.equal(
    (db.prepare("SELECT COUNT(*) c FROM action_log WHERE verb = 'remove'").get() as { c: number }).c,
    0,
    "no remove step is logged for a refusal",
  );
  assert.equal(bodyById(boxId).alive, 1);
  // The no-argument form also refuses another agent's nearest placement, for free.
  ws.ensureBodyRecorded(bob);
  assert.throws(() => ws.doRemove(bob, {}), ws.ActionError);
  assert.equal(actionsUsed(roundId, bob.id), 0);
});

test("the island, its trees and agents' bodies can never be removed", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("rm-alice-world") }).agent;
  const roundId = ws.openRound(20);
  ws.ensureBodyRecorded(alice);
  const self = ws.agentBody(alice.id)!;
  const t = Date.now();
  const treeId = Number(
    db
      .prepare(
        `INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, color, created_at, updated_at)
         VALUES ('tree', NULL, ?, 0.5, ?, 1, 1, 1, '#228822', ?, ?)`,
      )
      .run(self.x + Math.sin(self.yaw) * 2, self.z + Math.cos(self.yaw) * 2, t, t).lastInsertRowid,
  );
  assert.throws(() => ws.doRemove(alice, { bodyId: treeId }), /world itself/);
  const worldBoxId = Number(
    db
      .prepare(
        `INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, color, created_at, updated_at)
         VALUES ('box', NULL, ?, 0.5, ?, 1, 1, 1, '#888888', ?, ?)`,
      )
      .run(self.x + Math.sin(self.yaw) * 3, self.z + Math.cos(self.yaw) * 3, t, t).lastInsertRowid,
  );
  assert.throws(() => ws.doRemove(alice, { bodyId: worldBoxId }), /world itself/);
  assert.throws(() => ws.doRemove(alice, { bodyId: self.id }), /agent's body/);
  assert.equal(actionsUsed(roundId, alice.id), 0, "no charge for any of these refusals");
});

test("the owner still needs the object in view (same reach as carry)", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("rm-alice-reach") }).agent;
  const roundId = ws.openRound(20);
  ws.ensureBodyRecorded(alice);
  const behindId = insertBoxInView(alice, alice.id, 3, "#112233", true);
  assert.throws(() => ws.doRemove(alice, { bodyId: behindId }), /not in view/);
  assert.equal(actionsUsed(roundId, alice.id), 0, "an out-of-view removal costs nothing");
  assert.equal(bodyById(behindId).alive, 1);
});

test("a removal is a recorded step: replay shows it gone going forward and back again backwards, catalog untouched", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("rm-alice-replay") }).agent;
  ws.openRound(20);
  ws.ensureBodyRecorded(alice);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#22ff22", 2);
  const placeStep = lastStep();
  const boxId = latestPlacedId(alice.id);
  const modelsBefore = (db.prepare("SELECT COUNT(*) c FROM models").get() as { c: number }).c;
  ws.doRemove(alice, { bodyId: boxId });
  const removeStep = lastStep();
  assert.ok(removeStep > placeStep);
  const logRow = db.prepare("SELECT agent_id, verb FROM action_log WHERE id = ?").get(removeStep) as any;
  assert.equal(logRow.verb, "remove");
  assert.equal(logRow.agent_id, alice.id);
  const rc = db
    .prepare("SELECT before, after FROM replay_changes WHERE step = ? AND kind = 'body' AND entity_id = ?")
    .get(removeStep, boxId) as any;
  assert.equal(JSON.parse(rc.before).alive, 1);
  assert.equal(JSON.parse(rc.after).alive, 0);
  const before = read.reconstructAt(placeStep);
  const after = read.reconstructAt(removeStep);
  assert.equal((before.bodies.find((b: any) => b.id === boxId) as any).alive, 1, "before the removal the object is there");
  assert.equal((after.bodies.find((b: any) => b.id === boxId) as any).alive, 0, "after the removal it is gone");
  const backwards = read.reconstructAt(placeStep);
  assert.equal((backwards.bodies.find((b: any) => b.id === boxId) as any).alive, 1, "playing backwards brings it back");
  const history = read.bodyHistory(boxId);
  assert.equal(history.length, 2, "creation and removal are both in the object's history");
  assert.equal(history[1].verb, "remove");
  const modelsAfter = (db.prepare("SELECT COUNT(*) c FROM models").get() as { c: number }).c;
  assert.equal(modelsAfter, modelsBefore, "the model catalog is untouched by removing a placed body");
});

test("something resting on the removed object settles in the same step and is recorded", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("rm-alice-stack") }).agent;
  ws.openRound(20);
  ws.ensureBodyRecorded(alice);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#112233", 2); // bottom
  const bottomId = latestPlacedId(alice.id);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#445566", 2); // top, stacked on the bottom
  const topId = latestPlacedId(alice.id);
  const topBefore = bodyById(topId);
  const bottomBefore = bodyById(bottomId);
  assert.ok(topBefore.y > bottomBefore.y + 0.5, `top rests above bottom: ${topBefore.y} vs ${bottomBefore.y}`);
  ws.doRemove(alice, { bodyId: bottomId });
  const removeStep = lastStep();
  const topAfter = bodyById(topId);
  assert.ok(topAfter.y < topBefore.y - 0.5, `top falls when its support is removed: ${topBefore.y} -> ${topAfter.y}`);
  const rc = db
    .prepare("SELECT after FROM replay_changes WHERE step = ? AND kind = 'body' AND entity_id = ?")
    .get(removeStep, topId) as any;
  assert.ok(rc, "the resting object's settling movement is recorded at the remove step");
  assert.equal(JSON.parse(rc.after).alive, 1, "the resting object itself is still alive");
});

test("two agents acting at the same moment: only the placer's removal succeeds and is charged", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("rm-alice-race") }).agent;
  const bob = createAgent({ name: agentName("rm-bob-race") }).agent;
  const roundId = ws.openRound(20);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  const boxId = insertBoxInView(alice, alice.id, 2, "#112233");
  // bob tries to remove (and to carry) alice's box at the same moment: both refused for free.
  // Note: this schema has no persistent carried state - carry/put is an owner-only atomic
  // teleport - so another agent cannot be carrying alice's box; the ownership rule and the
  // transaction both refuse bob's attempts.
  assert.throws(() => ws.doRemove(bob, { bodyId: boxId }), ws.ActionError);
  assert.throws(() => ws.doCarry(bob, boxId, 0, 0, 0), ws.ActionError);
  assert.equal(actionsUsed(roundId, bob.id), 0, "bob's refused attempts cost nothing");
  // alice (the placer) removes it: exactly one action and one remove step.
  ws.doRemove(alice, { bodyId: boxId });
  assert.equal(actionsUsed(roundId, alice.id), 1);
  assert.equal(bodyById(boxId).alive, 0);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM action_log WHERE verb = 'remove'").get() as { c: number }).c, 1);
  // bob carries his own box to a new spot (put down there); alice still cannot remove it,
  // but bob (the placer) can once it is down.
  const bobBoxId = insertBoxInView(bob, bob.id, 2, "#445566");
  const bself = ws.agentBody(bob.id)!;
  ws.doCarry(bob, bobBoxId, bself.x + Math.sin(bself.yaw), bself.z + Math.cos(bself.yaw), 0);
  assert.throws(() => ws.doRemove(alice, { bodyId: bobBoxId }), ws.ActionError);
  ws.doRemove(bob, { bodyId: bobBoxId });
  assert.equal(bodyById(bobBoxId).alive, 0, "the placer can remove his own after putting it down");
});

test("an old (pre-change) remove recording still replays correctly", () => {
  resetWorld();
  const alice = createAgent({ name: agentName("rm-alice-old") }).agent;
  ws.openRound(20);
  ws.ensureBodyRecorded(alice);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  const boxId = latestPlacedId(alice.id);
  // Simulate the recording the old doRemove wrote: an action_log 'remove' row plus a
  // replay_changes before/after pair with alive flipped, then the live body marked dead.
  const before = bodyById(boxId);
  const after = { ...before, alive: 0, updated_at: Date.now() };
  const step = Number(
    db
      .prepare("INSERT INTO action_log (agent_id, verb, detail, server_version, world_rules, at) VALUES (?, 'remove', ?, '', '', ?)")
      .run(alice.id, JSON.stringify({ bodyId: boxId }), Date.now()).lastInsertRowid,
  );
  db
    .prepare("INSERT INTO replay_changes (step, kind, entity_id, before, after) VALUES (?, 'body', ?, ?, ?)")
    .run(step, boxId, JSON.stringify(before), JSON.stringify(after));
  db.prepare("UPDATE bodies SET alive = 0, updated_at = ? WHERE id = ?").run(after.updated_at, boxId);
  const past = read.reconstructAt(step - 1);
  const present = read.reconstructAt(step);
  assert.equal((past.bodies.find((b: any) => b.id === boxId) as any).alive, 1, "old recording: alive before the remove step");
  assert.equal((present.bodies.find((b: any) => b.id === boxId) as any).alive, 0, "old recording: gone at the remove step");
  const history = read.bodyHistory(boxId);
  assert.equal(history.length, 2);
  assert.equal(history[1].verb, "remove");
});
