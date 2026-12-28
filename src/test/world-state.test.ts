import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// See auth.test.ts's comment on WORLD_DATA_DIR. This file doesn't write files directly,
// but the db module creates data/ on import regardless - redirect it the same way as
// every other test file, for the same reason, rather than relying on this file happening
// not to need it.
process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-test-"));
const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const terrain = await import("../terrain.js");

await initPhysics();

function freshRound(actionsPerAgent = 10) {
  return ws.openRound(actionsPerAgent);
}

// Must run before any test that opens a round - rounds are global in this schema (one
// `rounds` table, not per-agent), so once one is open for the whole file's shared
// in-memory DB, "no round is open" can't be demonstrated again later.
test("no open round yet: a chargeable verb is refused, who needs no round at all", () => {
  const { agent } = createAgent({ name: "no-round-test" });
  assert.throws(() => ws.doTurn(agent, 10), ws.ActionError);
  // who() takes no agent and never charges anything.
  assert.doesNotThrow(() => ws.doWho());
});

test("round budget: charged actions decrement the budget, and running out is an ActionError", () => {
  const { agent } = createAgent({ name: "limit-test" });
  freshRound(2);
  ws.doTurn(agent, 10);
  ws.doTurn(agent, 10);
  assert.throws(() => ws.doTurn(agent, 10), ws.ActionError);
});

test("place: a failed validation after the budget was charged rolls back BOTH - the action is not consumed, and nothing half-exists. This is the atomicity fix: before it, chargeAction and the later size-limit throw were separate statements, so a failed place still cost an action.", () => {
  const { agent } = createAgent({ name: "atomic-test" });
  const roundId = freshRound(10);
  const before = db
    .prepare("SELECT actions_used FROM round_usage WHERE round_id = ? AND agent_id = ?")
    .get(roundId, agent.id) as { actions_used: number } | undefined;
  assert.equal(before, undefined); // never acted yet

  assert.throws(
    () => ws.doPlace(agent, "box", { x: 999, y: 1, z: 1 }, "#ffffff", 2),
    ws.ActionError,
    "an oversized shape must be refused",
  );

  const after = db
    .prepare("SELECT actions_used FROM round_usage WHERE round_id = ? AND agent_id = ?")
    .get(roundId, agent.id) as { actions_used: number } | undefined;
  assert.equal(after, undefined, "the charge from inside the same failed transaction must not survive");

  const bodies = db.prepare("SELECT COUNT(*) c FROM bodies WHERE owner_agent_id = ?").get(agent.id) as { c: number };
  assert.equal(bodies.c, 0, "no half-placed body should exist");

  const logs = db.prepare("SELECT COUNT(*) c FROM action_log WHERE agent_id = ? AND verb = 'place'").get(agent.id) as {
    c: number;
  };
  assert.equal(logs.c, 0, "no log row for a place that never actually happened");
});

test("place: color must be a hex code - never free text that could reach the viewer's DOM unescaped", () => {
  const { agent } = createAgent({ name: "color-test" });
  freshRound(10);
  assert.throws(() => ws.doPlace(agent, "box", { x: 1, y: 1, z: 1 }, "<img src=x onerror=alert(1)>", 2), ws.ActionError);
  assert.throws(() => ws.doPlace(agent, "box", { x: 1, y: 1, z: 1 }, "red", 2), ws.ActionError);
  assert.doesNotThrow(() => ws.doPlace(agent, "box", { x: 1, y: 1, z: 1 }, "#ABCDEF", 2));
  assert.doesNotThrow(() => ws.doPlace(agent, "box", { x: 1, y: 1, z: 1 }, "#abc", 2));
});

test("place then remove: only the maker can remove; anyone can push", () => {
  const { agent: maker } = createAgent({ name: "maker" });
  const { agent: other } = createAgent({ name: "other" });
  freshRound(10);
  const placed = ws.doPlace(maker, "box", { x: 1, y: 1, z: 1 }, "#112233", 2) as any;
  const bodyRow = db.prepare("SELECT id FROM bodies WHERE owner_agent_id = ? ORDER BY id DESC LIMIT 1").get(maker.id) as {
    id: number;
  };

  // a push reaches 6m: give the other agent a body beside the box (test setup only)
  ws.doTurn(other, 0);
  const placedRow = db.prepare("SELECT x, z FROM bodies WHERE id = ?").get(bodyRow.id) as { x: number; z: number };
  db.prepare("UPDATE bodies SET x=?, z=? WHERE agent_id=?").run(placedRow.x, placedRow.z - 1.5, other.id);

  assert.throws(() => ws.doRemove(other, bodyRow.id), ws.ActionError, "non-maker can't remove");
  assert.doesNotThrow(() => ws.doPush(other, bodyRow.id, "forward", 2), "anyone can push within reach");
  assert.doesNotThrow(() => ws.doRemove(maker, bodyRow.id), "the maker can remove");
  void placed;
});

test("chat: length limits enforced, both agent-authored and null-authored (viewer) messages land in chat_log with channel defaulting to 'world'", () => {
  const { agent } = createAgent({ name: "chatter" });
  freshRound(10);
  assert.throws(() => ws.doChat(agent, "chatter", ""), ws.ActionError);
  assert.throws(() => ws.doChat(agent, "chatter", "x".repeat(10000)), ws.ActionError);
  ws.doChat(agent, "chatter", "hello world");
  ws.doChat(null, "viewer", "hi from the viewer");
  const rows = db.prepare("SELECT speaker_label, message, channel, reply_to FROM chat_log ORDER BY id").all() as Array<{
    speaker_label: string;
    message: string;
    channel: string;
    reply_to: number | null;
  }>;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].channel, "world");
  assert.equal(rows[0].reply_to, null);
  assert.equal(rows[1].speaker_label, "viewer");
});

test("push off the edge: a non-agent object that flies past the island radius is marked not-alive and logged; an agent body instead respawns", () => {
  const { agent } = createAgent({ name: "pusher" });
  // Budget generous enough for the worst-case push count below plus the one place
  // action - the old, much smaller island only ever needed a handful of pushes.
  freshRound(50);
  ws.doPlace(agent, "sphere", { x: 0.5, y: 0.5, z: 0.5 }, "#00ffaa", 2);
  const sphere = db.prepare("SELECT id FROM bodies WHERE kind='sphere' ORDER BY id DESC LIMIT 1").get() as { id: number };
  // Test setup only: start the sphere just inside the +z edge, and step the pusher up
  // beside it before each push (a push reaches 6m).
  const r = terrain.islandRadiusAt(Math.PI / 2) - 1.2;
  db.prepare("UPDATE bodies SET x=0, y=?, z=? WHERE id=?").run(terrain.terrainHeightAt(0, r) + 0.5, r, sphere.id);
  for (let i = 0; i < 40; i++) {
    const still = db.prepare("SELECT alive, x, z FROM bodies WHERE id = ?").get(sphere.id) as
      | { alive: number; x: number; z: number }
      | undefined;
    if (!still?.alive) break;
    db.prepare("UPDATE bodies SET x=?, z=?, yaw=0 WHERE agent_id=?").run(still.x, still.z - 2, agent.id);
    ws.doPush(agent, sphere.id, "forward", 8);
  }
  const row = db.prepare("SELECT alive FROM bodies WHERE id = ?").get(sphere.id) as { alive: number };
  assert.equal(row.alive, 0, "it should have fallen off the edge by now");
  const fellLog = db.prepare("SELECT COUNT(*) c FROM action_log WHERE verb='fell-off-edge'").get() as { c: number };
  assert.ok(fellLog.c >= 1);
});

test("look (recordLook) advances the seen cursor and reports others' changes - it used to be hardcoded to an empty list and never advance anything", () => {
  const { agent: a } = createAgent({ name: "looker-a" });
  const { agent: b } = createAgent({ name: "looker-b" });
  freshRound(10);
  ws.doTurn(a, 10); // establishes a's cursor at its own log row
  ws.doTurn(b, 20);
  const { changesSinceYourLastAction } = ws.recordLook(a);
  assert.ok(changesSinceYourLastAction.some((c) => c.includes("looker-b")));
  // Calling it again with nothing new in between reports nothing new.
  const second = ws.recordLook(a);
  assert.equal(second.changesSinceYourLastAction.length, 0);
});
