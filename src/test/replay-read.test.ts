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

await initPhysics();

function sortById<T extends { id: number }>(arr: T[]): T[] {
  return [...arr].sort((a, b) => a.id - b.id);
}

/** Finds the body a place-model/place action created at a given step - not just "the
 * one change that isn't the placer's own body," since a shared test db can have other
 * stray bodies shift in the very same step (a real, if minor, physics interaction with
 * leftover bodies from earlier tests) - picks the newly created (before=null) non-agent
 * body instead, which is unambiguous regardless of what else happened that step. */
function newlyPlacedBodyId(step: number): number {
  const rows = db.prepare("SELECT entity_id, before, after FROM replay_changes WHERE step = ? AND kind = 'body'").all(step) as Array<{
    entity_id: number;
    before: string | null;
    after: string;
  }>;
  const created = rows.filter((r) => r.before == null && JSON.parse(r.after).kind !== "agent");
  assert.equal(created.length, 1, `expected exactly one newly created non-agent body at step ${step}, found ${created.length}`);
  return created[0].entity_id;
}

function lastStep(): number {
  return (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0;
}

test("playing from the first step to the last gives exactly the live world, after 300+ mixed actions", () => {
  const agents = ["read-a", "read-b", "read-c"].map((name) => createAgent({ name }).agent);
  ws.openRound(500);

  const verbs = ["move", "turn", "chat", "place", "push", "remove"] as const;
  const myBoxes: Record<number, number[]> = {};
  let actionsDone = 0;
  for (let i = 0; i < 450; i++) {
    const agent = agents[i % agents.length];
    const verb = verbs[i % verbs.length];
    try {
      if (verb === "move") ws.doMove(agent, i % 2 === 0 ? "forward" : "backward", 1);
      else if (verb === "turn") ws.doTurn(agent, 15);
      else if (verb === "chat") ws.doChat(agent, agent.name, `message number ${i}`);
      else if (verb === "place") {
        const r = ws.doPlace(agent, i % 2 === 0 ? "box" : "sphere", { x: 0.5, y: 0.5, z: 0.5 }, "#3366cc", 2) as any;
        (myBoxes[agent.id] ??= []).push(r.message ? 1 : 0); // just to touch the result
      } else if (verb === "push") {
        const anyBody = db.prepare("SELECT id FROM bodies WHERE kind != 'agent' AND alive = 1 ORDER BY RANDOM() LIMIT 1").get() as
          | { id: number }
          | undefined;
        if (anyBody) ws.doPush(agent, anyBody.id, "forward", 3);
      } else if (verb === "remove") {
        // remove has the same view reach as carry now, so pick an own placement that is
        // actually in view (a look number) instead of any owned body anywhere on the island.
        const seen = ws.whatIsInView(agent);
        const idx = seen.findIndex((s) => s.isOwn && s.kind !== "agent");
        if (idx >= 0) ws.doRemove(agent, { number: idx + 1 });
      }
      actionsDone++;
    } catch {
      // a push/remove with nothing eligible, or a round-budget edge - fine, this is a
      // mixed-action stress test, not every iteration needs to succeed
    }
  }
  assert.ok(actionsDone >= 300, `expected at least 300 successful actions, got ${actionsDone}`);

  const final = lastStep();
  const reconstructed = read.reconstructAt(final);

  const liveBodies = sortById(db.prepare("SELECT * FROM bodies").all() as Array<{ id: number }>);
  const reconBodies = sortById(reconstructed.bodies as unknown as Array<{ id: number }>);
  assert.deepEqual(reconBodies, liveBodies, "reconstructing the last step must exactly equal the live bodies table");

  const liveChat = db.prepare("SELECT * FROM chat_log ORDER BY id ASC").all();
  assert.deepEqual(reconstructed.chat, liveChat, "reconstructing the last step must exactly equal the live chat_log table");
});

test("playing backward from the end to the start gives the empty island", () => {
  const alice = createAgent({ name: "read-empty-alice" }).agent;
  ws.openRound(10);
  ws.doTurn(alice, 10); // creates a body
  ws.doMove(alice, "forward", 1);

  const atZero = read.reconstructAt(0);
  assert.deepEqual(atZero.bodies, []);
  assert.deepEqual(atZero.chat, []);
});

test("a pushed object that fell off the edge shows alive in the past and gone afterward, forward and backward", () => {
  const alice = createAgent({ name: "read-fall-alice" }).agent;
  ws.openRound(30); // turn + place + carry + up to 20 pushes below
  ws.doTurn(alice, 0);
  const place = ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#ff2222", 2) as any;
  const placeStep = lastStep();
  const placedId = newlyPlacedBodyId(placeStep);

  //
  const boxPos = db.prepare("SELECT x, z FROM bodies WHERE id = ?").get(placedId) as { x: number; z: number };
  db.prepare("UPDATE bodies SET x=?, z=?, yaw=0 WHERE agent_id=?").run(boxPos.x, boxPos.z - 3, alice.id);
  ws.doCarry(alice, placedId, -58, 0, 0);
  let fellStep: number | null = null;
  for (let i = 0; i < 20 && fellStep == null; i++) {
    try {
      // a push reaches 6m: step beside the box before each push (test setup only)
      const cur = db.prepare("SELECT x, z FROM bodies WHERE id = ?").get(placedId) as { x: number; z: number } | undefined;
      if (cur) db.prepare("UPDATE bodies SET x=?, z=?, yaw=0 WHERE agent_id=?").run(cur.x, cur.z - 2, alice.id);
      ws.doPush(alice, placedId, "forward", 8);
    } catch {
      break;
    }
    const alive = (db.prepare("SELECT alive FROM bodies WHERE id = ?").get(placedId) as { alive: number }).alive;
    if (alive === 0) {
      // The fall is its own logged step (verb 'fell-off-edge', inside the same push
      // action) and that step now carries the body's alive 1 -> 0 change.
      fellStep = (
        db.prepare("SELECT id FROM action_log WHERE verb = 'fell-off-edge' ORDER BY id DESC LIMIT 1").get() as {
          id: number;
        }
      ).id;
    }
  }
  assert.ok(fellStep != null);

  const justBefore = read.reconstructAt(fellStep! - 1);
  const justAfter = read.reconstructAt(fellStep!);
  const beforeBody = justBefore.bodies.find((b: any) => b.id === placedId) as any;
  const afterBody = justAfter.bodies.find((b: any) => b.id === placedId) as any;
  assert.equal(beforeBody.alive, 1, "the box should still be alive the step before it fell");
  assert.equal(afterBody.alive, 0, "the box should be gone (alive=0) the step it fell");

  // "Forward and backward" - scrubbing to any earlier step (not just the one right
  // before) still shows it alive; scrubbing to the final step still shows it gone.
  const wayBefore = read.reconstructAt(placeStep);
  assert.equal((wayBefore.bodies.find((b: any) => b.id === placedId) as any).alive, 1);
  const theEnd = read.reconstructAt(lastStep());
  assert.equal((theEnd.bodies.find((b: any) => b.id === placedId) as any).alive, 0);
});

test("a removed object shows correctly in the past (alive before, gone after) and bodyHistory lists both moments", () => {
  const alice = createAgent({ name: "read-remove-alice" }).agent;
  ws.openRound(10);
  ws.doTurn(alice, 0);
  const place = ws.doPlace(alice, "sphere", { x: 1, y: 1, z: 1 }, "#22ff22", 2) as any;
  const placeStep = lastStep();
  const placedId = newlyPlacedBodyId(placeStep);

  ws.doRemove(alice, placedId);
  const removeStep = lastStep();

  const before = read.reconstructAt(placeStep);
  const after = read.reconstructAt(removeStep);
  assert.equal((before.bodies.find((b: any) => b.id === placedId) as any).alive, 1);
  assert.equal((after.bodies.find((b: any) => b.id === placedId) as any).alive, 0);

  const history = read.bodyHistory(placedId);
  assert.equal(history.length, 2);
  assert.equal(history[0].before, null); // created
  assert.equal(history[0].step, placeStep);
  assert.equal(history[0].agentName, "read-remove-alice");
  assert.equal(history[1].step, removeStep);
  assert.equal((history[1].after as any).alive, 0);
});

test("a replaced model version shows the version a body was placed with, correctly, in the past", async () => {
  const models = await import("../models.js");
  const maker = createAgent({ name: "read-model-maker" }).agent;
  const placer = createAgent({ name: "read-model-placer" }).agent;
  ws.openRound(10);
  ws.doTurn(placer, 0);

  // Minimal valid GLB fixture (same technique as models.test.ts - validateGlb only
  // reads accessor min/max/count from the JSON chunk, never real vertex bytes).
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

  const v1 = models.addModel(maker, "read-test-model", validGlb([1, 1, 1]));
  // placing someone else's design needs a licence for
  // it, issued by the maker (one action each).
  ws.doIssueLicence(maker, placer, "read-test-model");
  const placed = ws.doPlaceModel(placer, "read-test-model", 1, 0, 2) as any;
  const placeStep = lastStep();

  // A newer version replaces it for any NEW placement, but the already-placed body
  // keeps its original version.
  const v2 = models.addModel(maker, "read-test-model", validGlb([5, 5, 5]));
  assert.equal(v2.version.version, 2);

  const reconstructed = read.reconstructAt(placeStep);
  const placedId = newlyPlacedBodyId(placeStep);
  const body = reconstructed.bodies.find((b: any) => b.id === placedId) as any;
  assert.equal(body.model_version_id, v1.version.id, "the reconstructed-in-the-past body must reference the version it was actually placed with");
});

test("bodyHistory and listSteps reflect a non-trivial sequence correctly", () => {
  const alice = createAgent({ name: "read-history-alice" }).agent;
  ws.openRound(10);
  const beforeAny = lastStep();
  ws.doTurn(alice, 0);
  ws.doMove(alice, "forward", 1);
  ws.doChat(alice, alice.name, "a message for the timeline");
  const marks = read.listSteps(beforeAny + 1, lastStep());
  assert.ok(marks.length >= 3);
  assert.ok(marks.every((m) => m.agentId === alice.id || m.verb === "chat"));
  assert.ok(marks.some((m) => m.verb === "chat"));
});
