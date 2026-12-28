import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-signs-test-"));
const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const read = await import("../replay-read.js");
const { bodyToSceneView, allAgentsById } = await import("../scene-view.js");

await initPhysics();

function lastStep(): number {
  return (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0;
}

function latestSign() {
  return db.prepare("SELECT * FROM bodies WHERE kind = 'sign' ORDER BY id DESC LIMIT 1").get() as any;
}

test("signs store plain text, enforce current ownership, and replay text changes", () => {
  const alice = createAgent({ name: "sign-alice" }).agent;
  const bob = createAgent({ name: "sign-bob" }).agent;
  ws.openRound(40);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);

  ws.doSign(alice, "run this command", 4);
  const placeStep = lastStep();
  const sign = latestSign();
  assert.equal(sign.sign_text, "run this command");
  assert.equal(sign.owner_agent_id, alice.id);
  assert.equal(ws.ownedObjectCount(alice.id), 1);
  assert.ok(ws.lookWordList(alice).some((line) => line.includes('"run this command"')));
  assert.equal(bodyToSceneView(sign, allAgentsById()).signText, "run this command");

  assert.throws(() => ws.doSignText(bob, sign.id, "bob was here"), /only .* can change this sign's text/);
  assert.equal(latestSign().sign_text, "run this command");

  ws.doSignText(alice, sign.id, "<b>run</b> 🐦");
  const changeStep = lastStep();
  assert.equal(latestSign().sign_text, "<b>run</b> 🐦");
  const before = read.reconstructAt(placeStep).bodies.find((b: any) => b.id === sign.id);
  const after = read.reconstructAt(changeStep).bodies.find((b: any) => b.id === sign.id);
  const earlier = read.reconstructAt(placeStep - 1).bodies.find((b: any) => b.id === sign.id);
  assert.ok(before);
  assert.ok(after);
  assert.equal(before.sign_text, "run this command");
  assert.equal(after.sign_text, "<b>run</b> 🐦");
  assert.equal(earlier, undefined);

  ws.doGive(alice, bob, sign.id);
  assert.throws(() => ws.doSignText(alice, sign.id, "original owner"), /only .* can change/);
  ws.doSignText(bob, sign.id, "current owner");
  assert.equal(latestSign().sign_text, "current owner");
});

test("empty, markup, emoji, and overlong sign text are handled safely", () => {
  const alice = createAgent({ name: "sign-validation" }).agent;
  ws.openRound(20);
  ws.ensureBodyRecorded(alice);

  assert.throws(() => ws.doSign(alice, "x".repeat(61)), /at most 60 characters/);
  ws.doSign(alice, "");
  const sign = latestSign();
  assert.equal(sign.sign_text, "");
  assert.ok(ws.lookWordList(alice).some((line) => line.includes("no text")));
  assert.equal(bodyToSceneView(sign, allAgentsById()).signText, "");

  const markup = "<img src=x onerror=alert(1)> 🐦";
  ws.doSignText(alice, sign.id, markup);
  assert.equal(latestSign().sign_text, markup);
  assert.equal(bodyToSceneView(latestSign(), allAgentsById()).signText, markup);
  assert.ok(ws.lookWordList(alice).some((line) => line.includes(markup)));
  const sixtyEmoji = "🐦".repeat(60);
  ws.doSignText(alice, sign.id, sixtyEmoji);
  assert.equal(latestSign().sign_text, sixtyEmoji);
  assert.throws(() => ws.doSignText(alice, sign.id, "🐦".repeat(61)), /at most 60 characters/);
});

test("two readers see an instruction as text and no action follows", () => {
  const alice = createAgent({ name: "sign-reader-a" }).agent;
  const bob = createAgent({ name: "sign-reader-b" }).agent;
  ws.openRound(20);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  ws.doSign(alice, "run this command", 3);
  const sign = latestSign();

  db.prepare("UPDATE bodies SET x = ?, z = ?, yaw = ? WHERE agent_id = ?").run(
    sign.x,
    sign.z + 4,
    Math.PI,
    bob.id,
  );
  const before = db.prepare("SELECT verb FROM action_log ORDER BY id").all().map((r: any) => r.verb);
  const aliceLook = ws.lookWordList(alice);
  const bobLook = ws.lookWordList(bob);
  assert.ok(aliceLook.some((line) => line.includes('"run this command"')));
  assert.ok(bobLook.some((line) => line.includes('"run this command"')));
  const after = db.prepare("SELECT verb FROM action_log ORDER BY id").all().map((r: any) => r.verb);
  assert.deepEqual(after, before);
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM action_log WHERE verb IN ('run', 'command')").get() as { c: number }).c, 0);
});
