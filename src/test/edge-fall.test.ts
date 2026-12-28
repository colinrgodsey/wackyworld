import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Same scratch-db setup as the other test files (see auth.test.ts's comment on
// WORLD_DATA_DIR): an in-memory db and a throwaway data dir per test file.
process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-test-"));
const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const read = await import("../replay-read.js");
const { terrainHeightAt, islandRadiusAt, nearestNamedPlace, MEADOW_RADIUS, terrainProps } = await import("../terrain.js");

await initPhysics();

/** Test setup only: drop an agent's body at (x, z) facing yaw - bypasses physics the
 * same way the other suites pin bodies when they need a known starting position. */
function setBody(agentId: number, x: number, z: number, yaw = 0): void {
  db.prepare("UPDATE bodies SET x=?, y=?, z=?, yaw=?, vx=0, vy=0, vz=0 WHERE agent_id=?").run(
    x,
    terrainHeightAt(x, z) + 1.0,
    z,
    yaw,
    agentId,
  );
}

function fellCount(agentId: number): number {
  return (
    db.prepare("SELECT COUNT(*) c FROM action_log WHERE verb = 'fall-respawn' AND agent_id = ?").get(agentId) as {
      c: number;
    }
  ).c;
}

function usedActions(roundId: number, agentId: number): number {
  const row = db
    .prepare("SELECT actions_used FROM round_usage WHERE round_id = ? AND agent_id = ?")
    .get(roundId, agentId) as { actions_used: number } | undefined;
  return row?.actions_used ?? 0;
}

test("look warns when the island edge is close and stays quiet in the middle of the meadow", () => {
  const { agent } = createAgent({ name: "edge-look" });
  ws.openRound(10);
  ws.doTurn(agent, 0);
  db.prepare("UPDATE bodies SET x=0, z=0 WHERE agent_id=?").run(agent.id);
  const meadow = ws.lookMessage(ws.agentBody(agent.id)!);
  assert.match(meadow, /^looked \(near the meadow\)/);
  assert.ok(!meadow.includes("warning"), "no edge warning out in the middle of the meadow");

  // 2.5m inside the edge straight out from the center.
  setBody(agent.id, islandRadiusAt(0) - 2.5, 0);
  const near = ws.lookMessage(ws.agentBody(agent.id)!);
  assert.ok(near.includes("warning: the island edge is"), `near the edge look should warn, got: ${near}`);
  assert.ok(near.includes("2.5m away"), `the warning should say how far, got: ${near}`);

  // 6m in: outside the warning distance, so no warning again.
  setBody(agent.id, islandRadiusAt(0) - 6, 0);
  assert.ok(!ws.lookMessage(ws.agentBody(agent.id)!).includes("warning"));
});

test("walking off is allowed: the fall is its own step and the agent comes back clear on the meadow with its remaining actions", () => {
  const { agent } = createAgent({ name: "edge-walker" });
  const roundId = ws.openRound(5);
  ws.doTurn(agent, 0); // creates the body, 1 action
  const body = ws.agentBody(agent.id)!;
  // Right by the edge, facing straight out (+x).
  setBody(agent.id, islandRadiusAt(0) - 1.5, 0, Math.PI / 2);
  const usedBefore = usedActions(roundId, agent.id);

  const res = ws.doMove(agent, "forward", 5);
  assert.ok(res.message.includes("fell off the edge and respawned"), `the mover should be told they fell: ${res.message}`);

  const after = ws.agentBody(agent.id)!;
  assert.equal(nearestNamedPlace(after.x, after.z), "the meadow");
  assert.ok(Math.abs(Math.hypot(after.x, after.z) - MEADOW_RADIUS * 0.6) < 0.01, "respawn lands on the meadow ring");
  assert.ok(ws.isClearSpawnSpot(after.x, after.z, after.id), "the respawn spot must be clear of everything");

  const fallRow = db
    .prepare("SELECT id, agent_id, verb, detail FROM action_log WHERE verb = 'fall-respawn' AND agent_id = ? ORDER BY id DESC LIMIT 1")
    .get(agent.id) as { id: number; agent_id: number; verb: string; detail: string };
  assert.equal(fallRow.agent_id, agent.id);
  assert.equal(JSON.parse(fallRow.detail).bodyId, body.id);

  // Only the move was charged - the fall did not eat another action, and the round goes on.
  assert.equal(usedActions(roundId, agent.id), usedBefore + 1);
  assert.doesNotThrow(() => ws.doTurn(agent, 10), "the rest of the round's actions are still usable");
});

test("being pushed off gets the same fall step and a clear respawn, and costs the pushed agent no action", () => {
  const { agent: pusher } = createAgent({ name: "edge-pusher" });
  const { agent: victim } = createAgent({ name: "edge-victim" });
  const roundId = ws.openRound(30);
  ws.doTurn(pusher, 0);
  ws.doTurn(victim, 0);
  const victimBody = ws.agentBody(victim.id)!;
  // Near the edge on the +z side: a forward push is +z (dirAngle 0).
  setBody(victim.id, 0, islandRadiusAt(Math.PI / 2) - 1.5);
  // a push reaches 6m: stand the pusher right beside the victim (test setup only)
  setBody(pusher.id, 0, islandRadiusAt(Math.PI / 2) - 4);
  const usedBefore = usedActions(roundId, victim.id);

  let pushedOff = false;
  for (let i = 0; i < 8 && !pushedOff; i++) {
    const before = fellCount(victim.id);
    ws.doPush(pusher, victimBody.id, "forward", 8);
    pushedOff = fellCount(victim.id) > before;
  }
  assert.ok(pushedOff, "the victim should have been pushed off the edge");

  const vb = ws.agentBody(victim.id)!;
  assert.equal(nearestNamedPlace(vb.x, vb.z), "the meadow");
  assert.ok(ws.isClearSpawnSpot(vb.x, vb.z, vb.id), "the pushed-off agent respawns on a clear spot too");
  assert.equal(usedActions(roundId, victim.id), usedBefore, "being pushed off costs the victim no action");
});

test("an object that goes over is gone from the world, stays in the history, and its owner is told", () => {
  const { agent: owner } = createAgent({ name: "edge-owner" });
  const { agent: pusher } = createAgent({ name: "edge-object-pusher" });
  ws.openRound(40);
  ws.doTurn(owner, 0);
  ws.doTurn(pusher, 0);
  ws.doPlace(owner, "box", { x: 1, y: 1, z: 1 }, "#ff3300", 2);
  const box = db
    .prepare("SELECT id FROM bodies WHERE owner_agent_id = ? AND kind = 'box' ORDER BY id DESC LIMIT 1")
    .get(owner.id) as { id: number };
  // Test setup only: start the box right by the edge, then have the other agent push it off.
  const r = islandRadiusAt(Math.PI / 2) - 1.2;
  db.prepare("UPDATE bodies SET x=0, y=?, z=? WHERE id=?").run(terrainHeightAt(0, r) + 1, r, box.id);
  // a push reaches 6m: stand the pusher near the box (test setup only)
  setBody(pusher.id, 0, r - 3);
  let fell = false;
  let pusherSaw: string[] = [];
  for (let i = 0; i < 8 && !fell; i++) {
    const res = ws.doPush(pusher, box.id, "forward", 8);
    pusherSaw = res.changesSinceYourLastAction ?? [];
    fell = (db.prepare("SELECT alive FROM bodies WHERE id = ?").get(box.id) as { alive: number }).alive === 0;
  }
  assert.ok(fell, "the box should have gone over the edge");
  assert.ok(
    pusherSaw.some((c) => c.includes("something placed by edge-owner fell off the edge")),
    `the bystander sees the generic line naming the owner: ${JSON.stringify(pusherSaw)}`,
  );

  const row = db
    .prepare("SELECT id, agent_id, detail FROM action_log WHERE verb = 'fell-off-edge' AND detail LIKE ? ORDER BY id DESC LIMIT 1")
    .get(`%"bodyId":${box.id}%`) as { id: number; agent_id: number | null; detail: string };
  assert.equal(row.agent_id, null);
  const detail = JSON.parse(row.detail);
  assert.equal(detail.bodyId, box.id);
  assert.equal(detail.ownerAgentId, owner.id);
  assert.equal(detail.kind, "box");

  // The owner is told on their next look: the change reads as theirs, not as "something".
  const { changesSinceYourLastAction: ownerSaw } = ws.recordLook(owner);
  assert.ok(
    ownerSaw.some((c) => c.includes("edge-object-pusher pushed your box off the edge and it's gone")),
    `the owner should be told it was theirs, and who pushed it: ${JSON.stringify(ownerSaw)}`,
  );

  // Gone from the world, but still in the replay history on both sides of the fall step.
  const aliveBefore = read.reconstructAt(row.id - 1).bodies.find((b) => b.id === box.id)!.alive;
  const aliveAfter = read.reconstructAt(row.id).bodies.find((b) => b.id === box.id)!.alive;
  assert.equal(aliveBefore, 1, "the box is still alive the step before it fell");
  assert.equal(aliveAfter, 0, "the box is gone on the step it fell");
  assert.equal((db.prepare("SELECT alive FROM bodies WHERE id = ?").get(box.id) as { alive: number }).alive, 0);
});

test("nobody may spawn inside something: spawnPoint only returns clear spots on the meadow ring", () => {
  for (let i = 0; i < 25; i++) {
    const sp = ws.spawnPoint();
    assert.ok(Math.abs(Math.hypot(sp.x, sp.z) - MEADOW_RADIUS * 0.6) < 0.01, "spawn stays on the meadow ring");
    assert.ok(ws.isClearSpawnSpot(sp.x, sp.z), "spawnPoint returned a spot inside something");
  }

  // Fill the whole ring with big blockers except one gap - whatever angle is still clear
  // right now (other tests' bodies live somewhere around the ring too).
  const ringR = MEADOW_RADIUS * 0.6;
  let gapAngle = -1;
  for (let i = 0; i < 72; i++) {
    const a = (i * Math.PI * 2) / 72;
    if (ws.isClearSpawnSpot(Math.cos(a) * ringR, Math.sin(a) * ringR)) {
      gapAngle = a;
      break;
    }
  }
  assert.ok(gapAngle >= 0, "expected at least one clear spot on the ring to start from");

  const N = 48;
  const ins = db.prepare(
    "INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, color, created_at, updated_at) VALUES ('box', NULL, ?, ?, ?, 5, 1, 5, '#000001', ?, ?)",
  );
  const t = Date.now();
  const madeIds: number[] = [];
  let aBlocked = -1;
  for (let i = 0; i < N; i++) {
    const a = (i * Math.PI * 2) / N;
    let diff = Math.abs(a - gapAngle);
    if (diff > Math.PI) diff = Math.PI * 2 - diff;
    if (diff < 0.38) continue; // leave the clear gap
    madeIds.push(Number(ins.run(Math.cos(a) * ringR, 0.5, Math.sin(a) * ringR, t, t).lastInsertRowid));
    aBlocked = a;
  }
  try {
    assert.equal(ws.isClearSpawnSpot(Math.cos(gapAngle) * ringR, Math.sin(gapAngle) * ringR), true, "the gap should be clear");
    assert.equal(ws.isClearSpawnSpot(Math.cos(aBlocked) * ringR, Math.sin(aBlocked) * ringR), false, "a blocked ring spot is not clear");

    // Random tries can't find the blocked ring, so the sweep fallback has to land in the gap.
    for (let i = 0; i < 10; i++) {
      const sp = ws.spawnPoint();
      assert.ok(ws.isClearSpawnSpot(sp.x, sp.z), "spawnPoint must skip blockers and pick the one clear spot");
    }

    // A real fall-respawn lands on that same clear spot rather than inside a blocker.
    const { agent } = createAgent({ name: "edge-clear-spawn" });
    ws.openRound(5);
    ws.doTurn(agent, 0);
    setBody(agent.id, islandRadiusAt(0) - 1.5, 0, Math.PI / 2);
    ws.doMove(agent, "forward", 5);
    const after = ws.agentBody(agent.id)!;
    assert.equal(fellCount(agent.id), 1, "the clear-spawn agent should have fallen off");
    assert.equal(nearestNamedPlace(after.x, after.z), "the meadow");
    assert.ok(ws.isClearSpawnSpot(after.x, after.z, after.id), "the respawn must not be inside a blocker");
  } finally {
    for (const id of madeIds) db.prepare("DELETE FROM bodies WHERE id = ?").run(id);
  }
});

test("replay forward and backward across a fall: the fall step itself shows the respawn, the step before shows the walker near the edge", () => {
  const { agent } = createAgent({ name: "edge-replay" });
  ws.openRound(200);
  ws.doTurn(agent, 0);
  const bodyId = ws.agentBody(agent.id)!.id;
  // Last test in this file: drop the other tests' leftover bodies so the walker has a
  // clear, repeatable run out to the edge instead of bumping into a parked test agent.
  db.prepare("DELETE FROM bodies WHERE kind = 'agent' AND agent_id != ?").run(agent.id);
  // Walk out to the edge for real (recorded moves, not test setup) toward a point past
  // it - along whichever of 36 directions is clear of trees and rocks (the random spawn
  // can face one, which stalled the walk and flaked this test).
  const start = ws.agentBody(agent.id)!;
  const props = terrainProps();
  let targetX = islandRadiusAt(0) + 8;
  let targetZ = 0;
  for (let k = 0; k < 36; k++) {
    const angle = (k * Math.PI * 2) / 36;
    const tx = Math.cos(angle) * (islandRadiusAt(angle) + 8);
    const tz = Math.sin(angle) * (islandRadiusAt(angle) + 8);
    let clear = true;
    for (let s = 0; s <= 80 && clear; s++) {
      const px = start.x + ((tx - start.x) * s) / 80;
      const pz = start.z + ((tz - start.z) * s) / 80;
      for (const prop of props) {
        if (Math.hypot(prop.x - px, prop.z - pz) < prop.colliderRadius + 1.2) {
          clear = false;
          break;
        }
      }
    }
    if (clear) {
      targetX = tx;
      targetZ = tz;
      break;
    }
  }
  let fell = false;
  for (let i = 0; i < 40 && !fell; i++) {
    const b = ws.agentBody(agent.id)!;
    const desiredYaw = Math.atan2(targetX - b.x, targetZ - b.z);
    let deltaDeg = ((desiredYaw - b.yaw) * 180) / Math.PI;
    while (deltaDeg > 180) deltaDeg -= 360;
    while (deltaDeg < -180) deltaDeg += 360;
    if (Math.abs(deltaDeg) > 4) ws.doTurn(agent, deltaDeg);
    ws.doMove(agent, "forward", 5);
    fell = fellCount(agent.id) > 0;
  }
  assert.ok(fell, "expected the walker to fall off the edge");

  const fallStep = (
    db.prepare("SELECT id FROM action_log WHERE verb = 'fall-respawn' AND agent_id = ? ORDER BY id DESC LIMIT 1").get(agent.id) as {
      id: number;
    }
  ).id;
  const atBefore = read.reconstructAt(fallStep - 1).bodies.find((b) => b.id === bodyId)!;
  const atFall = read.reconstructAt(fallStep).bodies.find((b) => b.id === bodyId)!;
  assert.ok(Math.hypot(atBefore.x, atBefore.z) > MEADOW_RADIUS, "the step before the fall has the walker out near the edge");
  assert.ok(
    Math.abs(Math.hypot(atFall.x, atFall.z) - MEADOW_RADIUS * 0.6) < 0.01,
    "the fall step itself shows the walker back on the meadow ring",
  );
  assert.equal(nearestNamedPlace(atFall.x, atFall.z), "the meadow");

  // The fall step's own body change carries before (near the edge) -> after (respawned).
  const changed = db
    .prepare("SELECT before, after FROM replay_changes WHERE step = ? AND kind = 'body' AND entity_id = ?")
    .get(fallStep, bodyId) as { before: string; after: string } | undefined;
  assert.ok(changed, "the fall step itself must carry the walker's body change");
  const afterState = JSON.parse(changed!.after);
  assert.ok(Math.abs(Math.hypot(afterState.x, afterState.z) - MEADOW_RADIUS * 0.6) < 0.01);
  const beforeState = JSON.parse(changed!.before);
  assert.ok(Math.hypot(beforeState.x, beforeState.z) > MEADOW_RADIUS);

  // Stepping backward to the step before puts the walker back at the pre-fall spot, and
  // the timeline marks the fall step by name.
  const backAgain = read.reconstructAt(fallStep - 1).bodies.find((b) => b.id === bodyId)!;
  assert.equal(backAgain.x, atBefore.x);
  assert.equal(backAgain.z, atBefore.z);
  const mark = read.listSteps(fallStep, fallStep)[0];
  assert.equal(mark.verb, "fall-respawn");
  assert.equal(mark.agentName, "edge-replay");
});
