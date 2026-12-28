import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// This test used to depend on fixed ids from the live world (the LOOK_LIVE_GIFT_CASES
// env), so playing a round could break it. It makes its own data now - its own giver,
// receiver, round and gift. When a copy of the live database is
// there it runs on a copy of it (so the look-size check is against a real, busy world);
// otherwise on a fresh database file.
const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const liveDb =
  process.env.WORLD_LIVE_DB_PATH || path.join(DIST_DIR, "..", "data", "world.db");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-live-gifts-"));
const copy = path.join(tmp, "world.db");
if (fs.existsSync(liveDb)) {
  fs.copyFileSync(liveDb, copy);
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(liveDb + suffix)) fs.copyFileSync(liveDb + suffix, copy + suffix);
  }
}
process.env.WORLD_DB_PATH = copy;
process.env.WORLD_DATA_DIR = path.join(tmp, "data");

const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const { nearestNamedPlace } = await import("../terrain.js");

await initPhysics();

test("a gift notice starts at the top with its location, and a normal look stays under 4 KB", () => {
  const seq = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
  const giver = createAgent({ name: `giftcase-giver-${seq}` }).agent;
  const receiver = createAgent({ name: `giftcase-receiver-${seq}` }).agent;
  ws.openRound(50);
  ws.ensureBodyRecorded(giver);
  ws.ensureBodyRecorded(receiver);

  ws.doPlace(giver, "box", { x: 1, y: 1, z: 1 }, "#cc7722", 2);
  const placed = db
    .prepare("SELECT * FROM bodies WHERE owner_agent_id = ? AND kind = 'box' ORDER BY id DESC LIMIT 1")
    .get(giver.id) as { id: number; x: number; z: number };
  assert.ok(placed, "the giver placed its own box");
  ws.doGive(giver, receiver, { bodyId: placed.id });

  const giftLog = db
    .prepare("SELECT id, detail FROM action_log WHERE verb = 'give' ORDER BY id DESC LIMIT 1")
    .get() as { id: number; detail: string };
  assert.ok(JSON.parse(giftLog.detail).toAgentId === receiver.id, "the gift log row is the one this test just made");

  const agentRow = db.prepare("SELECT * FROM agents WHERE id = ?").get(receiver.id) as any;
  const body = ws.agentBody(receiver.id);
  assert.ok(agentRow && body, "the receiver has an agent row and a body");
  const giftBody = db.prepare("SELECT x, z FROM bodies WHERE id = ?").get(placed.id) as { x: number; z: number };

  const preview = ws.previewLookChanges(receiver.id);
  const noticeCount = preview.noticeLogIds.length;
  assert.ok(noticeCount > 0, "the gift is a pending personal notice");
  const notices = preview.entries.slice(0, noticeCount).map((e: any) => e.text);
  const message = ws.lookReplyMessage(agentRow, body, notices);
  const firstLine = message.split("\n")[0];
  assert.ok(firstLine.startsWith(`${giver.name} gave you a #cc7722 box`), `first look line is the gift: ${firstLine}`);
  const expectedLocation = `at (${giftBody.x.toFixed(1)}, ${giftBody.z.toFixed(1)}), near ${nearestNamedPlace(giftBody.x, giftBody.z)}`;
  assert.ok(firstLine.includes(expectedLocation), `first look line includes the gift location: ${firstLine}`);

  const general = preview.changesSinceYourLastAction.slice(noticeCount);
  assert.ok(!general.includes(notices[0]), "the top notice is not duplicated in the general change list");

  // the whole look reply - notices, look line, slots, word list, change list - fits in 4 KB
  const words = ws.lookWordList(agentRow);
  const lines = [message, words.length ? words.map((l) => `- ${l}`).join("\n") : "- nothing in view"];
  if (general.length) {
    lines.push("\nsince your last action:");
    for (const text of general) lines.push(text.startsWith("and ") && text.includes("earlier changes") ? text : `- ${text}`);
  }
  assert.ok(Buffer.byteLength(lines.join("\n") + "\n", "utf8") < 4096, "normal look remains below 4 KB");

  // and it is shown once: acknowledged at the top, not again next time
  const shown = ws.recordLook(receiver);
  assert.ok(shown.notices.length >= 1);
  assert.equal(ws.recordLook(receiver).notices.length, 0, "the gift notice is not shown twice");
});
