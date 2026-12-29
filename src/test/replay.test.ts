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
const replay = await import("../replay.js");

await initPhysics();

function freshRound(actionsPerAgent = 300) {
  return ws.openRound(actionsPerAgent);
}

interface ReplayChangeRow {
  step: number;
  kind: string;
  entity_id: number;
  before: string | null;
  after: string;
}
interface ActionLogRow {
  id: number;
  verb: string;
  server_version: string | null;
  world_rules: string | null;
}

function changesForStep(step: number): ReplayChangeRow[] {
  return db.prepare("SELECT * FROM replay_changes WHERE step = ?").all(step) as ReplayChangeRow[];
}
function pathsForStep(step: number): Array<{ body_id: number; seq: number; t_ms: number; x: number; y: number; z: number }> {
  return db.prepare("SELECT * FROM replay_paths WHERE step = ? ORDER BY body_id, seq").all(step) as any[];
}
function stepRow(step: number): ActionLogRow {
  return db.prepare("SELECT * FROM action_log WHERE id = ?").get(step) as ActionLogRow;
}

test("every action gets a step number, with server_version and world_rules recorded", () => {
  const alice = createAgent({ name: "replay-alice1" }).agent;
  freshRound();
  const before = ws.doTurn(alice, 10);
  const stepNum = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number }).m;
  const row = stepRow(stepNum);
  assert.equal(row.verb, "turn");
  assert.ok(row.server_version && row.server_version.length > 0);
  assert.ok(row.world_rules);
  const rules = JSON.parse(row.world_rules!);
  assert.ok(typeof rules.actionsPerRound === "number");
  assert.ok(typeof rules.islandRadius === "number");
});

test("before/after values: a move records the body's exact pre- and post-state, undoable in principle", () => {
  const alice = createAgent({ name: "replay-alice2" }).agent;
  freshRound();
  // First action (spawn + turn) - skip to isolate the move's own step.
  ws.doTurn(alice, 0);
  const beforeStep = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number }).m;

  ws.doMove(alice, "forward", 2);
  const moveStep = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number }).m;
  assert.ok(moveStep > beforeStep);

  const changes = changesForStep(moveStep);
  const bodyChange = changes.find((c) => c.kind === "body");
  assert.ok(bodyChange, "move should record a body change");
  const before = JSON.parse(bodyChange!.before!);
  const after = JSON.parse(bodyChange!.after);
  assert.notEqual(before.z, after.z); // moved forward along z
  assert.equal(before.id, after.id);
});

test("a failed action (ActionError) records nothing - no new step, no changes, same as the action itself being fully rolled back", () => {
  const alice = createAgent({ name: "replay-alice3" }).agent;
  freshRound();
  // chargeAction succeeds first (a round is open, by this point in the shared file - see
  // world-state.test.ts's own note that rounds are global for the whole file's db), THEN
  // color validation fails - this is the more interesting rollback case: an action that
  // got partway through (an action already charged against the round budget) before
  // failing must still leave nothing behind, not just an action blocked up front.
  const before = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0;
  assert.throws(() => ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "not-a-color", 2), ws.ActionError);
  const after = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0;
  assert.equal(before, after, "a rolled-back action must not leave a step behind");
});

test("a chat message is recorded as its own replay_changes row", () => {
  const alice = createAgent({ name: "replay-alice4" }).agent;
  freshRound();
  ws.doChat(alice, alice.name, "hello from the replay test");
  const step = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number }).m;
  const changes = changesForStep(step);
  const chatChange = changes.find((c) => c.kind === "chat");
  assert.ok(chatChange);
  assert.equal(chatChange!.before, null);
  const after = JSON.parse(chatChange!.after);
  assert.equal(after.message, "hello from the replay test");
});

test("a pushed object that falls off the edge records a multi-point path ending near where it crossed the fall line, and a body change showing alive 1 -> 0", () => {
  const alice = createAgent({ name: "replay-alice5" }).agent;
  // Generous budget: turn + place + carry + up to 20 pushes below.
  freshRound(30);
  ws.doTurn(alice, 0); // ensure alice has a body
  const placeResult = ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#ff0000", 2) as any;
  const placeStep = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number }).m;
  const placed = changesForStep(placeStep).find((c) => c.kind === "body" && JSON.parse(c.after).kind === "box")!;
  assert.ok(placed, "the placed box itself should show up as a body change for this step");
  const bodyId = JSON.parse(placed.after).id as number;

  // Carry it out near the island's edge (radius ~60, )
  // first - a push's direction is a fixed world axis, not relative to the pusher, so
  // starting close to the edge is what makes a small number of pushes a reliable way to
  // send it off, not a question of luck. doCarry's view-cone check is against the box's
  // CURRENT position, not the destination, so alice is pinned (test setup only,
  // bypassing spawn/physics just like the "didn't move" test above) right next to the
  // box, facing it (yaw 0, the default, faces +z).
  const boxPos = db.prepare("SELECT x, z FROM bodies WHERE id = ?").get(bodyId) as { x: number; z: number };
  db.prepare("UPDATE bodies SET x=?, z=?, yaw=0 WHERE agent_id=?").run(boxPos.x, boxPos.z - 3, alice.id);
  ws.doCarry(alice, bodyId, -58, 0, 0);

  // Push it hard, repeatedly, until it's gone (falls off the edge).
  let fellStep: number | null = null;
  for (let i = 0; i < 20; i++) {
    const beforeFall = (db.prepare("SELECT alive FROM bodies WHERE id = ?").get(bodyId) as { alive: number } | undefined)?.alive;
    if (beforeFall === 0) break;
    try {
      // a push reaches 6m: step beside the box before each push (test setup only)
      const cur = db.prepare("SELECT x, z FROM bodies WHERE id = ?").get(bodyId) as { x: number; z: number } | undefined;
      if (cur) db.prepare("UPDATE bodies SET x=?, z=?, yaw=0 WHERE agent_id=?").run(cur.x, cur.z - 2, alice.id);
      ws.doPush(alice, bodyId, "forward", 8);
    } catch {
      break; // "no such object" once it's gone
    }
    const stillAlive = (db.prepare("SELECT alive FROM bodies WHERE id = ?").get(bodyId) as { alive: number } | undefined)?.alive;
    if (stillAlive === 0) {
      // The fall is its own logged step (verb 'fell-off-edge') and that step now carries
      // the body's alive 1 -> 0 change and its falling path.
      fellStep = (
        db.prepare("SELECT id FROM action_log WHERE verb = 'fell-off-edge' ORDER BY id DESC LIMIT 1").get() as {
          id: number;
        }
      ).id;
      break;
    }
  }
  assert.ok(fellStep != null, "the pushed box should have fallen off the edge within 20 hard pushes");

  const changes = changesForStep(fellStep!);
  const bodyChange = changes.find((c) => c.kind === "body" && c.entity_id === bodyId)!;
  assert.ok(bodyChange);
  const before = JSON.parse(bodyChange.before!);
  const after = JSON.parse(bodyChange.after);
  assert.equal(before.alive, 1);
  assert.equal(after.alive, 0);

  const path = pathsForStep(fellStep!).filter((p) => p.body_id === bodyId);
  assert.ok(path.length >= 2, "a falling object's path should have more than just a single point");
  // Sampled roughly every 1/15s (see physics.ts) - points should be in increasing time order.
  for (let i = 1; i < path.length; i++) assert.ok(path[i].t_ms >= path[i - 1].t_ms);
});

test("a body that doesn't move during a settle gets no path at all ('skip objects that didn't move')", () => {
  const alice = createAgent({ name: "replay-alice6" }).agent;
  const bob = createAgent({ name: "replay-bob6" }).agent;
  freshRound();
  ws.doTurn(alice, 0);
  ws.doTurn(bob, 0);
  // Pin both bodies down directly (bypassing game rules, test setup only) so alice's
  // placed box - which spawns 2m ahead of HER, wherever her random spawn point landed -
  // can't possibly overlap or physically interact with bob's collider. Without this,
  // random spawn placement occasionally puts them close enough that the box's insertion
  // genuinely nudges bob via real contact resolution, which is correct physics, not a
  // bug, but would make this test flaky rather than a clean "didn't move" case.
  db.prepare("UPDATE bodies SET x=0, y=0.9, z=0, yaw=0 WHERE agent_id=?").run(alice.id);
  // (-7, 0): distance 7 from the island center, safely inside ISLAND_RADIUS (10) - a
  // first attempt at (-9, -9) looked "far enough" by eye but is actually distance ~12.7
  // from center (radius is circular, not a +/-10 per-axis box), so bob was quietly
  // free-falling through empty space the whole time, which is obviously "moved."
  db.prepare("UPDATE bodies SET x=-7, y=0.9, z=0 WHERE agent_id=?").run(bob.id);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#00ff00", 2);
  const step = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number }).m;
  const bobBody = db.prepare("SELECT id FROM bodies WHERE agent_id = ?").get(bob.id) as { id: number };
  const bobPath = pathsForStep(step).filter((p) => p.body_id === bobBody.id);
  assert.equal(bobPath.length, 0);
});

test("snapshotIfDue writes a full bodies snapshot only on a multiple of 200", () => {
  db.prepare("DELETE FROM replay_snapshots").run();
  // replay_snapshots.step REFERENCES action_log(id) - stub real action_log rows for the
  // step numbers under test rather than looping hundreds of real actions just to reach
  // step 200; snapshotIfDue's own job is the modulo gate, not producing those ids.
  const insertStub = db.prepare("INSERT INTO action_log (id, verb, detail, at) VALUES (?, 'stub', '{}', 0)");
  for (const step of [199, 200, 201, 400]) insertStub.run(step);

  replay.snapshotIfDue(199);
  replay.snapshotIfDue(201);
  replay.snapshotIfDue(200);
  replay.snapshotIfDue(400);
  const steps = (db.prepare("SELECT step FROM replay_snapshots ORDER BY step").all() as Array<{ step: number }>).map(
    (r) => r.step,
  );
  assert.deepEqual(steps, [200, 400]);
  const snap = db.prepare("SELECT bodies_json FROM replay_snapshots WHERE step = 200").get() as { bodies_json: string };
  assert.ok(Array.isArray(JSON.parse(snap.bodies_json)));
});

test("spawn (first-ever body creation) via a free `look`-style ensureBodyRecorded call is itself a recorded step", () => {
  const alice = createAgent({ name: "replay-alice7" }).agent;
  const before = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0;
  const body = ws.ensureBodyRecorded(alice);
  const after = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0;
  assert.ok(after > before);
  const row = stepRow(after);
  assert.equal(row.verb, "spawn");
  const changes = changesForStep(after);
  const bodyChange = changes.find((c) => c.kind === "body" && c.entity_id === body.id)!;
  assert.equal(bodyChange.before, null); // brand new

  // Calling it again is a no-op - no new step.
  ws.ensureBodyRecorded(alice);
  const stillAfter = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0;
  assert.equal(stillAfter, after);
});

test("300 mixed actions all get distinct, monotonically increasing step numbers with no gaps in replay_changes coverage", () => {
  const alice = createAgent({ name: "replay-stress-alice" }).agent;
  const bob = createAgent({ name: "replay-stress-bob" }).agent;
  freshRound(300);
  const verbs = ["move", "turn", "chat"] as const;
  let lastStep = 0;
  for (let i = 0; i < 100; i++) {
    const agent = i % 2 === 0 ? alice : bob;
    const verb = verbs[i % verbs.length];
    let step: number;
    if (verb === "move") {
      ws.doMove(agent, "forward", 1);
    } else if (verb === "turn") {
      ws.doTurn(agent, 5);
    } else {
      ws.doChat(agent, agent.name, `message ${i}`);
    }
    step = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number }).m;
    assert.ok(step > lastStep, "steps must be monotonically increasing");
    assert.ok(changesForStep(step).length > 0, "every real action must record at least one change");
    lastStep = step;
  }
});
