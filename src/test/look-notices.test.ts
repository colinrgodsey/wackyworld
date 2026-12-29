import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-look-notices-"));
const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");

await initPhysics();

let nameSeq = 0;
function resetWorld() {
  for (const t of ["replay_changes", "replay_paths", "replay_snapshots", "action_log", "chat_log", "round_usage", "rounds", "bodies"]) {
    db.prepare(`DELETE FROM ${t}`).run();
  }
}
function agentName(prefix: string): string {
  return `${prefix}-${++nameSeq}`;
}
function insertLog(agentId: number | null, verb: string, detail: unknown = {}): number {
  return Number(
    db
      .prepare("INSERT INTO action_log (agent_id, verb, detail, server_version, world_rules, at) VALUES (?, ?, ?, NULL, NULL, ?)")
      .run(agentId, verb, JSON.stringify(detail), Date.now()).lastInsertRowid,
  );
}
function insertOwnedBox(ownerId: number): number {
  const t = Date.now();
  return Number(
    db
      .prepare(
        `INSERT INTO bodies
         (kind, owner_agent_id, current_owner_agent_id, alive, x, y, z, yaw, size_x, size_y, size_z, color, created_at, updated_at)
         VALUES ('box', ?, ?, 1, 0, 1, 0, 0, 1, 1, 1, '#ffffff', ?, ?)`,
      )
      .run(ownerId, ownerId, t, t).lastInsertRowid,
  );
}

test("a gift 700 steps ago still reaches the top of a never-looked look, then is acknowledged once", () => {
  resetWorld();
  const sender = createAgent({ name: agentName("notice-sender") }).agent;
  const receiver = createAgent({ name: agentName("notice-receiver") }).agent;
  ws.openRound(1000);
  const giftId = insertLog(sender.id, "give", {
    bodyId: 1,
    fromAgentId: sender.id,
    toAgentId: receiver.id,
    toName: receiver.name,
    description: "box",
  });
  for (let i = 0; i < 700; i++) insertLog(sender.id, "turn", { degrees: i });

  const first = ws.previewLookChanges(receiver.id);
  assert.equal(first.entries.length, 15);
  assert.equal(first.entries[0].id, giftId);
  assert.equal(first.entries[0].personal, true);
  assert.match(first.entries[0].text, /gave you/);
  assert.equal(first.earlierChanges, 686);
  assert.match(first.changesSinceYourLastAction.at(-1)!, /and 686 earlier changes; use `world look --changes` for all of them/);

  const shown = ws.recordLook(receiver).changesSinceYourLastAction;
  assert.match(shown[0], /gave you/);
  const second = ws.recordLook(receiver).changesSinceYourLastAction;
  assert.equal(second.length, 0, "the same gift is not shown at the top twice");
});

test("a gift among many changes is first, the normal list is capped, and --changes returns the full range", () => {
  resetWorld();
  const sender = createAgent({ name: agentName("many-sender") }).agent;
  const receiver = createAgent({ name: agentName("many-receiver") }).agent;
  ws.openRound(1000);
  const giftId = insertLog(sender.id, "give", {
    toAgentId: receiver.id,
    toName: receiver.name,
    description: "box",
  });
  for (let i = 0; i < 20; i++) insertLog(sender.id, "turn", { degrees: i });

  const all = ws.previewLookChanges(receiver.id, true);
  assert.equal(all.entries.length, 21);
  assert.equal(all.changesSinceYourLastAction.length, 21);
  assert.equal(all.earlierChanges, 0);

  const preview = ws.previewLookChanges(receiver.id);
  assert.equal(preview.entries.length, 15);
  assert.equal(preview.entries[0].id, giftId);
  assert.equal(preview.entries[0].personal, true);
  assert.ok(preview.entries.slice(1).every((e) => !e.personal));
  assert.equal(preview.earlierChanges, 6);
  assert.match(preview.changesSinceYourLastAction.at(-1)!, /and 6 earlier changes/);

  ws.recordLook(receiver);
  const afterBoundedLook = ws.recordLook(receiver, { allChanges: true });
  assert.equal(afterBoundedLook.changesSinceYourLastAction.length, 21, "--changes keeps already-seen notices in the history, in place");
  assert.equal(afterBoundedLook.notices.length, 0, "already-seen notices do not lead again");
  assert.ok(afterBoundedLook.changesSinceYourLastAction.includes(all.changesSinceYourLastAction.find((t) => t.includes("gave you"))!), "the seen notice is still in the history");
  assert.equal(ws.recordLook(receiver).changesSinceYourLastAction.length, 0);
});

test("personal gift notices are separate and include a synthetic body location", () => {
  resetWorld();
  const sender = createAgent({ name: agentName("location-sender") }).agent;
  const receiver = createAgent({ name: agentName("location-receiver") }).agent;
  ws.openRound(1000);
  ws.ensureBodyRecorded(receiver);
  const boxId = insertOwnedBox(sender.id);
  insertLog(sender.id, "give", {
    bodyId: boxId,
    toAgentId: receiver.id,
    toName: receiver.name,
    description: "box",
  });
  const result = ws.recordLook(receiver);
  assert.equal(result.noticeCount, 1);
  assert.equal(result.notices.length, 1);
  assert.match(result.notices[0], /gave you a box at \(0.0, 0.0\), near the meadow/);
  assert.equal(result.changesSinceYourLastAction.slice(result.noticeCount).length, 0);
  const message = ws.lookReplyMessage(receiver, ws.agentBody(receiver.id)!, result.notices);
  assert.equal(message.split("\n")[0], result.notices[0]);
});

test("a personal notice stays acknowledged across a new round", () => {
  resetWorld();
  const sender = createAgent({ name: agentName("round-sender") }).agent;
  const receiver = createAgent({ name: agentName("round-receiver") }).agent;
  ws.openRound(1000);
  const giftId = insertLog(sender.id, "give", { toAgentId: receiver.id, toName: receiver.name, description: "box" });
  ws.recordLook(receiver);
  ws.openRound(1000);
  const preview = ws.previewLookChanges(receiver.id);
  assert.equal(preview.entries.some((e) => e.id === giftId), false);
});

test("a person with no cursor gets the newest 15 rather than the whole history", () => {
  resetWorld();
  const sender = createAgent({ name: agentName("cursor-sender") }).agent;
  const receiver = createAgent({ name: agentName("cursor-receiver") }).agent;
  ws.openRound(1000);
  const ids: number[] = [];
  for (let i = 0; i < 20; i++) ids.push(insertLog(sender.id, "turn", { degrees: i }));

  const preview = ws.previewLookChanges(receiver.id);
  assert.equal(preview.entries.length, 15);
  assert.equal(preview.entries[0].id, ids[5]);
  assert.equal(preview.entries.at(-1)!.id, ids[19]);
  assert.equal(preview.earlierChanges, 5);
  assert.match(preview.changesSinceYourLastAction.at(-1)!, /and 5 earlier changes/);
});

test("your fall and removal from your slots are personal top notices, shown only once", () => {
  resetWorld();
  const other = createAgent({ name: agentName("slot-other") }).agent;
  const owner = createAgent({ name: agentName("slot-owner") }).agent;
  ws.openRound(1000);
  const boxId = insertOwnedBox(owner.id);
  const fallId = insertLog(null, "fell-off-edge", { bodyId: boxId, ownerAgentId: owner.id, kind: "box" });
  const removeId = insertLog(other.id, "remove", { bodyId: boxId });

  const preview = ws.previewLookChanges(owner.id);
  assert.equal(preview.entries[0].id, fallId);
  assert.equal(preview.entries[0].personal, true);
  assert.match(preview.entries[0].text, /your box fell off the edge/);
  assert.equal(preview.entries[1].id, removeId);
  assert.equal(preview.entries[1].personal, true);
  assert.match(preview.entries[1].text, /removed from your slots/);

  ws.recordLook(owner);
  const second = ws.previewLookChanges(owner.id);
  assert.equal(second.entries.some((e) => e.id === fallId || e.id === removeId), false);
});
