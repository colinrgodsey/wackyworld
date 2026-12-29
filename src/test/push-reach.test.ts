import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-push-reach-"));

const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const { terrainHeightAt, islandRadiusAt, nearestNamedPlace } = await import("../terrain.js");

await initPhysics();

let seq = 0;
function agent(name: string): any {
  return createAgent({ name: `${name}-${++seq}` }).agent;
}
function resetWorld(): void {
  for (const t of [
    "replay_changes",
    "replay_paths",
    "replay_snapshots",
    "action_log",
    "chat_log",
    "round_usage",
    "rounds",
    "licences",
    "swap_offers",
    "bodies",
    "model_versions",
    "models",
  ]) {
    db.prepare(`DELETE FROM ${t}`).run();
  }
  db.prepare("DELETE FROM agents WHERE is_observer = 0").run();
}
function putBody(agentId: number, x: number, y: number, z: number, yaw = 0): void {
  const b = ws.agentBody(agentId)!;
  db.prepare("UPDATE bodies SET x=?, y=?, z=?, vx=0, vy=0, vz=0, yaw=?, updated_at=? WHERE id=?").run(
    x,
    y,
    z,
    yaw,
    Date.now(),
    b.id,
  );
}
function putAgentNear(agentId: number, x: number, z: number, yaw = 0): void {
  putBody(agentId, x, terrainHeightAt(x, z) + 1.0, z, yaw);
}
function insertBox(x: number, y: number, z: number, sx: number, sy: number, sz: number, color = "#223344"): any {
  const t = Date.now();
  const info = db
    .prepare(
      `INSERT INTO bodies (kind, owner_agent_id, alive, x, y, z, yaw, size_x, size_y, size_z, color, created_at, updated_at)
       VALUES ('box', NULL, 1, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
    )
    .run(x, y, z, sx, sy, sz, color, t, t);
  return body(Number(info.lastInsertRowid));
}
function body(id: number): any {
  return db.prepare("SELECT * FROM bodies WHERE id = ?").get(id);
}
function usedActions(): number {
  return (db.prepare("SELECT COALESCE(SUM(actions_used), 0) as n FROM round_usage").get() as { n: number }).n;
}
function maxLog(): number {
  return (db.prepare("SELECT COALESCE(MAX(id), 0) as m FROM action_log").get() as { m: number }).m;
}

test("a push only reaches 6m: from further away it is refused for free and says the distance", () => {
  resetWorld();
  const a = agent("pr-far");
  ws.openRound(20);
  ws.doTurn(a, 0);
  putBody(a.id, 0, 1, 0, 0);
  const far = insertBox(0, 1, 8, 1, 2, 1, "#334455");
  const usedBefore = usedActions();
  const logBefore = maxLog();
  assert.throws(
    () => ws.doPush(a, far.id, "forward", 5),
    new RegExp(`body #${far.id} is 8\\.0m away - a push only reaches 6m`),
  );
  assert.equal(usedActions(), usedBefore, "a refused push costs no action");
  assert.equal(maxLog(), logBefore, "and writes no logged step");
  assert.equal(body(far.id).z, far.z, "and nothing moved");

  // just past the reach: 6.2m away
  const justOut = insertBox(0, 1, 6.2, 1, 2, 1, "#334455");
  assert.throws(() => ws.doPush(a, justOut.id, "forward", 5), /is 6\.2m away - a push only reaches 6m/);
  assert.equal(usedActions(), usedBefore, "still no action charged");
  assert.equal(body(justOut.id).z, justOut.z, "still nothing moved");
});

test("a push within reach works: at 5.9m and at 6.0m exactly", () => {
  resetWorld();
  const a = agent("pr-near");
  ws.openRound(20);
  ws.doTurn(a, 0);
  putBody(a.id, 0, 1, 0, 0);
  const near = insertBox(0, 1, 5.9, 1, 2, 1, "#336699");
  const usedBefore = usedActions();
  const res = ws.doPush(a, near.id, "forward", 4);
  assert.match(res.message, /^pushed it forward [0-9.]+m/, res.message);
  assert.ok(body(near.id).z > near.z, "the box moved");
  assert.equal(usedActions(), usedBefore + 1, "a real push costs one action");

  // exactly 6.0m: still in reach
  putBody(a.id, 0, 1, 0, 0);
  const edge = insertBox(0, 1, 6.0, 1, 2, 1, "#336699");
  assert.doesNotThrow(() => ws.doPush(a, edge.id, "forward", 4), "6.0m is within reach");
  assert.ok(body(edge.id).z > edge.z, "the box at exactly 6m moved too");
});

test("pushing someone else's box off the edge: it is gone and the owner is told who pushed it", () => {
  resetWorld();
  const owner = agent("pr-owner");
  const pusher = agent("pr-pusher");
  ws.openRound(60);
  ws.doTurn(owner, 0);
  ws.doTurn(pusher, 0);
  ws.doPlace(owner, "box", { x: 1, y: 1, z: 1 }, "#ff3300", 3);
  const box = db
    .prepare("SELECT * FROM bodies WHERE owner_agent_id = ? AND kind = 'box' ORDER BY id DESC LIMIT 1")
    .get(owner.id) as any;
  // Test setup only: the box sits just inside the +z edge, and the pusher stands beside it.
  const r = islandRadiusAt(Math.PI / 2) - 1.2;
  db.prepare("UPDATE bodies SET x=0, y=?, z=? WHERE id=?").run(terrainHeightAt(0, r) + 1, r, box.id);
  putAgentNear(pusher.id, 0, r - 3, 0);

  let fell = false;
  let pusherSaw: string[] = [];
  for (let i = 0; i < 8 && !fell; i++) {
    const res = ws.doPush(pusher, box.id, "forward", 8);
    pusherSaw = res.changesSinceYourLastAction ?? [];
    fell = body(box.id).alive === 0;
  }
  assert.ok(fell, "the box should have gone over the edge");

  const row = db
    .prepare("SELECT detail FROM action_log WHERE verb = 'fell-off-edge' AND detail LIKE ? ORDER BY id DESC LIMIT 1")
    .get(`%"bodyId":${box.id}%`) as { detail: string };
  const detail = JSON.parse(row.detail);
  assert.equal(detail.ownerAgentId, owner.id);
  assert.equal(detail.pushedByAgentId, pusher.id, "the fall is recorded as a push, naming who pushed");

  // the pusher (a bystander to the fall) still sees the generic line
  assert.ok(
    pusherSaw.some((c) => c.includes(`something placed by ${owner.name} fell off the edge`)),
    JSON.stringify(pusherSaw),
  );

  // the owner's next look names the pusher
  const { changesSinceYourLastAction: ownerSaw } = ws.recordLook(owner);
  assert.ok(
    ownerSaw.some((c) => c.includes(`${pusher.name} pushed your box off the edge and it's gone`)),
    `the owner should be told who pushed it: ${JSON.stringify(ownerSaw)}`,
  );
});

test("the owner pushing their own thing off is told \"you pushed your box off the edge and it's gone\"", () => {
  resetWorld();
  const owner = agent("pr-own-push");
  ws.openRound(60);
  ws.doTurn(owner, 0);
  ws.doPlace(owner, "box", { x: 1, y: 1, z: 1 }, "#ff3300", 3);
  const box = db
    .prepare("SELECT * FROM bodies WHERE owner_agent_id = ? AND kind = 'box' ORDER BY id DESC LIMIT 1")
    .get(owner.id) as any;
  const r = islandRadiusAt(Math.PI / 2) - 1.2;
  db.prepare("UPDATE bodies SET x=0, y=?, z=? WHERE id=?").run(terrainHeightAt(0, r) + 1, r, box.id);
  putAgentNear(owner.id, 0, r - 3, 0);
  let fell = false;
  for (let i = 0; i < 8 && !fell; i++) {
    ws.doPush(owner, box.id, "forward", 8);
    fell = body(box.id).alive === 0;
  }
  assert.ok(fell, "the owner's own box should have gone over the edge");
  const { changesSinceYourLastAction: ownerSaw } = ws.recordLook(owner);
  assert.ok(
    ownerSaw.some((c) => c.includes("you pushed your box off the edge and it's gone")),
    `the owner who pushed it is told so plainly: ${JSON.stringify(ownerSaw)}`,
  );
});

test("the push marker is cleared after a push (and after a refused one): a later fall on its own names nobody", () => {
  resetWorld();
  const a = agent("pr-clear");
  ws.openRound(60);
  ws.doTurn(a, 0);
  putBody(a.id, 0, 1, 0, 0);
  const near = insertBox(0, 1, 2, 1, 2, 1, "#445566");
  ws.doPush(a, near.id, "forward", 4); // a real push
  const far = insertBox(0, 1, 40, 1, 2, 1, "#445566");
  assert.throws(() => ws.doPush(a, far.id, "forward", 4), /away - a push only reaches/); // a refused push
  // a box dropped off the edge with no push at all
  const r = islandRadiusAt(Math.PI / 2) - 1.5;
  putAgentNear(a.id, 0, r, 0);
  const placed = ws.doPlace(a, "box", { x: 1, y: 1, z: 1 }, "#aa4422", 5);
  assert.match(placed.message, /it fell off the edge and is gone/, placed.message);
  const boxId = (db.prepare("SELECT id FROM bodies WHERE owner_agent_id = ? ORDER BY id DESC LIMIT 1").get(a.id) as any).id;
  const row = db
    .prepare("SELECT detail FROM action_log WHERE verb = 'fell-off-edge' AND detail LIKE ? ORDER BY id DESC LIMIT 1")
    .get(`%"bodyId":${boxId}%`) as { detail: string };
  assert.equal(JSON.parse(row.detail).pushedByAgentId, undefined, "no pusher is named for a fall that was not a push");
});

test("a push that fails halfway leaves no pusher marked, so the next agent's fall is not blamed on them", () => {
  resetWorld();
  const a = agent("pr-half-a");
  const b = agent("pr-half-b");
  ws.openRound(60);
  ws.doTurn(a, 0);
  ws.doTurn(b, 0);
  const r = islandRadiusAt(Math.PI / 2) - 1.2;
  const boxA = insertBox(0, terrainHeightAt(0, r) + 1, r, 1, 2, 1, "#445566");
  putAgentNear(a.id, 0, r - 3, 0);
  // a push that throws in the middle: the fall step cannot be written, so the push fails
  db.exec(
    "CREATE TEMP TRIGGER block_fell BEFORE INSERT ON action_log WHEN NEW.verb = 'fell-off-edge' BEGIN SELECT RAISE(ABORT, 'blocked for the test'); END;",
  );
  try {
    assert.throws(() => ws.doPush(a, boxA.id, "forward", 8), /blocked for the test/);
  } finally {
    db.exec("DROP TRIGGER block_fell;");
  }
  // agent b's own box then falls with no push at all: the record must name nobody
  putAgentNear(b.id, 0, r, 0);
  const placed = ws.doPlace(b, "box", { x: 1, y: 1, z: 1 }, "#aa4422", 5);
  assert.match(placed.message, /it fell off the edge and is gone/, placed.message);
  const boxB = (db.prepare("SELECT id FROM bodies WHERE owner_agent_id = ? ORDER BY id DESC LIMIT 1").get(b.id) as any).id;
  const row = db
    .prepare("SELECT detail FROM action_log WHERE verb = 'fell-off-edge' AND detail LIKE ? ORDER BY id DESC LIMIT 1")
    .get(`%"bodyId":${boxB}%`) as { detail: string };
  assert.equal(JSON.parse(row.detail).pushedByAgentId, undefined, "the failed push must not be blamed on agent a");
  const { changesSinceYourLastAction } = ws.recordLook(b);
  assert.ok(
    changesSinceYourLastAction.some((c) => c.includes("your box fell off the edge and is gone")),
    JSON.stringify(changesSinceYourLastAction),
  );
});

test("a box that goes over the edge without a push keeps the old message", () => {
  resetWorld();
  const owner = agent("pr-drop");
  ws.openRound(20);
  ws.doTurn(owner, 0);
  const r = islandRadiusAt(Math.PI / 2) - 1.5;
  putAgentNear(owner.id, 0, r, 0);
  // placing it further ahead puts it past the edge: it drops on the same step, nobody pushed
  const placed = ws.doPlace(owner, "box", { x: 1, y: 1, z: 1 }, "#aa4422", 5);
  assert.match(placed.message, /it fell off the edge and is gone/, placed.message);
  const boxId = (db.prepare("SELECT id FROM bodies WHERE owner_agent_id = ? ORDER BY id DESC LIMIT 1").get(owner.id) as any).id;
  const row = db
    .prepare("SELECT detail FROM action_log WHERE verb = 'fell-off-edge' AND detail LIKE ? ORDER BY id DESC LIMIT 1")
    .get(`%"bodyId":${boxId}%`) as { detail: string };
  const detail = JSON.parse(row.detail);
  assert.equal(detail.pushedByAgentId, undefined, "no pusher is recorded for a fall that was not a push");
  const { changesSinceYourLastAction } = ws.recordLook(owner);
  assert.ok(
    changesSinceYourLastAction.some((c) => c.includes("your box fell off the edge and is gone")),
    JSON.stringify(changesSinceYourLastAction),
  );
  assert.ok(
    !changesSinceYourLastAction.some((c) => c.includes("pushed your box")),
    "the plain message stays plain",
  );
});

test("an agent pushed off from within reach still comes back on the meadow, costing them no action", () => {
  resetWorld();
  const pusher = agent("pr-agent-pusher");
  const victim = agent("pr-agent-victim");
  ws.openRound(30);
  ws.doTurn(pusher, 0);
  ws.doTurn(victim, 0);
  const victimBody = ws.agentBody(victim.id)!;
  const r = islandRadiusAt(Math.PI / 2) - 1.5;
  putAgentNear(victim.id, 0, r, 0);
  putAgentNear(pusher.id, 0, r - 3, 0);
  const usedBefore = (db.prepare("SELECT actions_used FROM round_usage WHERE agent_id = ?").get(victim.id) as any)?.actions_used ?? 0;

  let pushedOff = false;
  for (let i = 0; i < 8 && !pushedOff; i++) {
    const before = (db.prepare("SELECT COUNT(*) c FROM action_log WHERE verb = 'fall-respawn' AND agent_id = ?").get(victim.id) as any).c;
    ws.doPush(pusher, victimBody.id, "forward", 8);
    pushedOff = (db.prepare("SELECT COUNT(*) c FROM action_log WHERE verb = 'fall-respawn' AND agent_id = ?").get(victim.id) as any).c > before;
  }
  assert.ok(pushedOff, "the victim should have been pushed off the edge");
  const vb = ws.agentBody(victim.id)!;
  assert.equal(nearestNamedPlace(vb.x, vb.z), "the meadow", "the pushed-off agent is back on the meadow");
  const usedAfter = (db.prepare("SELECT actions_used FROM round_usage WHERE agent_id = ?").get(victim.id) as any)?.actions_used ?? 0;
  assert.equal(usedAfter, usedBefore, "being pushed off costs the victim no action");
});
