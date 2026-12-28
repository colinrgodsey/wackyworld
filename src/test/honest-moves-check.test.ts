import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-hm-check-"));

const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const { islandRadiusAt } = await import("../terrain.js");
const { addModel } = await import("../models.js");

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
function putAgent(agentId: number, x: number, y: number, z: number, yaw: number): void {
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
function insertBox(ownerAgentId: number | null, x: number, y: number, z: number, sx = 1, sy = 1, sz = 1, color = "#778899"): any {
  const t = Date.now();
  const info = db
    .prepare(
      `INSERT INTO bodies (kind, owner_agent_id, alive, x, y, z, yaw, size_x, size_y, size_z, color, created_at, updated_at)
       VALUES ('box', ?, 1, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ownerAgentId, x, y, z, sx, sy, sz, color, t, t);
  return db.prepare("SELECT * FROM bodies WHERE id = ?").get(Number(info.lastInsertRowid));
}
function usedActions(): number {
  const r = db.prepare("SELECT COALESCE(SUM(actions_used), 0) as n FROM round_usage").get() as { n: number };
  return r.n;
}
function snap(): { log: number; bodies: number; used: number } {
  return {
    log: (db.prepare("SELECT COALESCE(MAX(id), 0) as m FROM action_log").get() as { m: number }).m,
    bodies: (db.prepare("SELECT COUNT(*) as c FROM bodies").get() as { c: number }).c,
    used: usedActions(),
  };
}
function minimalGlb(): Buffer {
  const json = Buffer.from(
    JSON.stringify({
      asset: { version: "2.0" },
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
      accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
    }),
  );
  const pad = (4 - (json.length % 4)) % 4;
  const jsonPadded = Buffer.concat([json, Buffer.alloc(pad, 0x20)]);
  const ch = Buffer.alloc(8);
  ch.writeUInt32LE(jsonPadded.length, 0);
  ch.writeUInt32LE(0x4e4f534a, 4);
  const h = Buffer.alloc(12);
  h.writeUInt32LE(0x46546c67, 0);
  h.writeUInt32LE(2, 4);
  h.writeUInt32LE(12 + 8 + jsonPadded.length, 8);
  return Buffer.concat([h, ch, jsonPadded]);
}

test("place --check on the ground: free, writes nothing, and the real place right after agrees", () => {
  resetWorld();
  const a = agent("hmc-ground");
  ws.openRound(50);
  ws.doTurn(a, 0);
  putAgent(a.id, 0, 1, 0, 0);
  const before = snap();
  const check = ws.doPlaceCheck(a, "box", { x: 1, y: 1, z: 1 }, "#4477cc", 3);
  assert.match(check.message, /would rest on the ground, at \(0\.0, 3\.0\), 3\.0m ahead of you/);
  assert.match(check.message, /no action used and nothing placed/);
  assert.deepEqual(snap(), before, "check charged nothing and wrote nothing");
  const placed = ws.doPlace(a, "box", { x: 1, y: 1, z: 1 }, "#4477cc", 3);
  assert.match(placed.message, /^placed a #4477cc box\n/);
  assert.ok(!placed.message.includes("on top of"), placed.message);
  assert.equal(usedActions(), before.used + 1, "the real place costs exactly one action");
});

test("place --check on top of something names it and whose, and the real place says the same", () => {
  resetWorld();
  const a = agent("hmc-top");
  const bob = agent("hmc-bob");
  ws.openRound(50);
  ws.doTurn(a, 0);
  ws.doTurn(bob, 0);
  putAgent(a.id, 0, 1, 0, 0);
  const mineBox = insertBox(a.id, 0, 0.5, 3, 1, 1, 1, "#112233");
  const before = snap();
  const check1 = ws.doPlaceCheck(a, "box", { x: 1, y: 1, z: 1 }, "#445566", 3);
  assert.match(
    check1.message,
    new RegExp(`would rest on top of a #112233 box #${mineBox.id} \\(yours\\), 1\\.0m off the ground`),
    check1.message,
  );
  assert.deepEqual(snap(), before, "still nothing written");
  const placed1 = ws.doPlace(a, "box", { x: 1, y: 1, z: 1 }, "#445566", 3);
  assert.ok(
    placed1.message.includes(` - on top of a #112233 box #${mineBox.id} (yours)`),
    placed1.message,
  );

  // someone else's box, "whose" in the answer
  resetWorld();
  const c = agent("hmc-top2");
  const d = agent("hmc-other");
  ws.openRound(50);
  ws.doTurn(c, 0);
  ws.doTurn(d, 0);
  putAgent(c.id, 0, 1, 0, 0);
  const theirs = insertBox(d.id, 0, 0.5, 3, 2, 1, 2, "#223344");
  const check2 = ws.doPlaceCheck(c, "box", { x: 1, y: 1, z: 1 }, "#556677", 3);
  assert.match(
    check2.message,
    new RegExp(`would rest on top of a #223344 box #${theirs.id} \\(${d.name}'s\\)`),
    check2.message,
  );
  const placed2 = ws.doPlace(c, "box", { x: 1, y: 1, z: 1 }, "#556677", 3);
  assert.ok(placed2.message.includes(` - on top of a #223344 box #${theirs.id} (${d.name}'s)`), placed2.message);
});

test("place --check against something, and a partial overlap that tips off: both match the real place", () => {
  resetWorld();
  const a = agent("hmc-beside");
  ws.openRound(50);
  ws.doTurn(a, 0);
  const box = insertBox(a.id, 0, 0.5, 3, 1, 1, 1, "#112233");
  // agent 1m west of the box, facing north: the new 1m box lands just touching its west face
  putAgent(a.id, -1.0, 1, 0, 0);
  const check = ws.doPlaceCheck(a, "box", { x: 1, y: 1, z: 1 }, "#77aa55", 3);
  assert.match(
    check.message,
    new RegExp(`would rest against a #112233 box #${box.id} \\(yours\\), on the ground`),
    check.message,
  );
  const placed = ws.doPlace(a, "box", { x: 1, y: 1, z: 1 }, "#77aa55", 3);
  assert.ok(!placed.message.includes("on top of"), `rests on the ground: ${placed.message}`);

  // only a sliver of the new box overlaps the old one: it tips off instead of staying on top
  resetWorld();
  const b = agent("hmc-tip");
  ws.openRound(50);
  ws.doTurn(b, 0);
  const support = insertBox(b.id, 0, 0.5, 3, 1, 1, 1, "#112233");
  putAgent(b.id, 0.9, 1, 0, 0);
  const tipCheck = ws.doPlaceCheck(b, "box", { x: 1, y: 1, z: 1 }, "#aa5555", 3);
  assert.match(tipCheck.message, /would rest on the ground/, tipCheck.message);
  const tipPlaced = ws.doPlace(b, "box", { x: 1, y: 1, z: 1 }, "#aa5555", 3);
  assert.ok(!tipPlaced.message.includes("on top of"), `check said ground, place agrees: ${tipPlaced.message}`);
  const restBox = db.prepare("SELECT * FROM bodies WHERE owner_agent_id = ? AND id != ? ORDER BY id DESC LIMIT 1").get(b.id, support.id) as any;
  assert.ok(Math.abs(restBox.y - restBox.size_y / 2 - 0) < 0.35, "it really ended up on the ground");
});

test("place --check off the edge, and the same for models with the licence check free", () => {
  resetWorld();
  const a = agent("hmc-edge");
  ws.openRound(50);
  ws.doTurn(a, 0);
  putAgent(a.id, islandRadiusAt(0) - 2, 1, 0, Math.PI / 2);
  const check = ws.doPlaceCheck(a, "box", { x: 1, y: 1, z: 1 }, "#333333", 5);
  assert.match(check.message, /would be off the edge at \([\d.-]+, 0\.0\), 5\.0m ahead of you - it would fall off the island and be gone/);
  const placed = ws.doPlace(a, "box", { x: 1, y: 1, z: 1 }, "#333333", 5);
  assert.match(placed.message, / - it fell off the edge and is gone/);

  // a model: the maker checks and places; someone without a licence is refused free
  resetWorld();
  const maker = agent("hmc-maker");
  const other = agent("hmc-nolicence");
  ws.openRound(50);
  ws.doTurn(maker, 0);
  ws.doTurn(other, 0);
  putAgent(maker.id, 0, 1, 0, 0);
  addModel(maker, "hmc-crate", minimalGlb());
  const mcheck = ws.doPlaceModelCheck(maker, "hmc-crate", 1, 0, 3);
  assert.match(mcheck.message, /^check: hmc-crate \([\d.]+x[\d.]+x[\d.]+m\) would rest on the ground/);
  const mplace = ws.doPlaceModel(maker, "hmc-crate", 1, 0, 3);
  const crate = db.prepare("SELECT * FROM bodies WHERE kind = 'model' ORDER BY id DESC LIMIT 1").get() as any;
  assert.match(mplace.message, /^placed hmc-crate \(made by hmc-maker/);
  assert.ok(!mplace.message.includes("on top of"));
  const mcheck2 = ws.doPlaceModelCheck(maker, "hmc-crate", 1, 0, 3);
  assert.ok(mcheck2.message.includes(`would rest on top of hmc-crate #${crate.id} (yours)`), mcheck2.message);

  const before = snap();
  assert.throws(() => ws.doPlaceModelCheck(other, "hmc-crate", 1, 0, 3), /no licence for "hmc-crate"/);
  assert.deepEqual(snap(), before, "a refused check costs nothing and writes nothing");
});

test("world locate: own things with #id, distance and compass direction; others only say whose", () => {
  resetWorld();
  const a = agent("hmc-loc");
  const bob = agent("hmc-locbob");
  ws.openRound(50);
  ws.doTurn(a, 0);
  ws.doTurn(bob, 0);
  putAgent(a.id, 0, 1, 0, 0);
  // north is -z and east is +x: yaw 0 faces +z (south), so the box straight ahead is south
  const north = insertBox(a.id, 0, 0.5, -10, 1, 1, 1, "#111111");
  const east = insertBox(a.id, 10, 0.5, 0, 1, 1, 1, "#222222");
  const south = insertBox(a.id, 0, 0.5, 10, 1, 1, 1, "#333333");
  const west = insertBox(a.id, -10, 0.5, 0, 1, 1, 1, "#444444");
  const ne = insertBox(a.id, 6, 0.5, -6, 1, 1, 1, "#555555");
  const theirs = insertBox(bob.id, 0, 0.5, 5, 1, 1, 1, "#999999");
  const before = snap();

  const all = ws.doLocate(a).message;
  assert.match(all, /^you own 5 of 25 things:/, all);
  assert.ok(all.includes(`#${south.id} a #333333 box, 10.0m south, straight ahead`), all);
  assert.ok(all.includes(`#${north.id} a #111111 box, 10.0m north, turn 180 degrees right`), all);
  assert.ok(all.includes(`#${east.id} a #222222 box, 10.0m east, turn 90 degrees left`), all);
  assert.ok(all.includes(`#${west.id} a #444444 box, 10.0m west, turn 90 degrees right`), all);
  assert.ok(all.includes(`#${ne.id} a #555555 box, 8.5m north-east, turn 135 degrees left`), all);
  assert.ok(!all.includes(`#${theirs.id} `), "other people's things are not in the list");
  assert.ok(!all.includes("north-east of you "), "sanity");

  assert.equal(
    ws.doLocate(a, { bodyId: north.id }).message,
    `#${north.id} a #111111 box, 10.0m north, turn 180 degrees right`,
  );
  // by look number: the number `world look` gives the south box, straight ahead in this view
  const view = ws.whatIsInView(a);
  const southIndex = view.findIndex((v: any) => v.bodyId === south.id);
  assert.ok(southIndex >= 0, "the south box is in view");
  const byNumber = ws.doLocate(a, { number: southIndex + 1 }).message;
  assert.equal(byNumber, `#${south.id} a #333333 box, 10.0m south, straight ahead`);

  const otherMsg = ws.doLocate(a, { bodyId: theirs.id }).message;
  assert.match(otherMsg, new RegExp(`#${theirs.id} a #999999 box is ${bob.name}'s, not one of your things`), otherMsg);
  assert.ok(!/\\d+\\.\\d+m /.test(otherMsg), `nothing more than look would show: ${otherMsg}`);

  assert.throws(() => ws.doLocate(a, { bodyId: 99999 }), /no such object/);
  assert.throws(() => ws.doLocate(a, { number: 9 }), /no look number 9/);
  assert.deepEqual(snap(), before, "locate is free and writes nothing");
});

test("following locate with turn and move really gets you to the thing: three places, three facings", () => {
  const places = [
    { x: -9, z: 4 },
    { x: 7, z: -8 },
    { x: 3, z: 9 },
  ];
  const facings = [0, Math.PI / 2, (-3 * Math.PI) / 4];
  const targetPos = { x: 1, z: -2 };
  for (const place of places) {
    for (const facing of facings) {
      resetWorld();
      const a = agent("hmc-walk");
      ws.openRound(400);
      ws.doTurn(a, 0);
      putAgent(a.id, place.x, 1, place.z, facing);
      const target = insertBox(a.id, targetPos.x, 0.5, targetPos.z, 1, 1, 1, "#123456");
      let arrived = false;
      let walks = 0;
      for (let step = 0; step < 16 && !arrived; step++) {
        const line = ws.doLocate(a, { bodyId: target.id }).message;
        const m = /^#\d+ .*?, ([\d.]+)m ([a-z-]+), (straight ahead|turn (\d+) degrees? (left|right))$/.exec(line);
        assert.ok(m, line);
        const dist = Number(m![1]);
        if (dist <= 1.2) {
          arrived = true;
          break;
        }
        if (m![3] !== "straight ahead") {
          const deg = Number(m![4]) * (m![5] === "left" ? 1 : -1);
          ws.doTurn(a, deg);
        }
        ws.doMove(a, "forward", Math.max(0.3, Math.min(5, dist / 1.3)));
        walks++;
      }
      const me = ws.agentBody(a.id)!;
      const finalDist = Math.hypot(me.x - targetPos.x, me.z - targetPos.z);
      assert.ok(
        arrived && finalDist <= 1.2,
        `from (${place.x}, ${place.z}) facing ${facing.toFixed(2)}: ended ${finalDist.toFixed(2)}m from the box after ${walks} walks`,
      );
      assert.ok(walks >= 1, "it really walked there");
    }
  }
});

test("the sun rises in the east on this compass (north is -z, east is +x)", () => {
  const scenePath = path.resolve(import.meta.dirname, "..", "..", "web", "scene.js");
  const src = fs.readFileSync(scenePath, "utf8");
  const frames: Array<{ t: number; x: number; y: number; z: number }> = [];
  const re = /t:\s*([0-9.]+)[^\n]*\n\s*sunPos:\s*new THREE\.Vector3\((-?[\d.]+),\s*(-?[\d.]+),\s*(-?[\d.]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) frames.push({ t: Number(m[1]), x: Number(m[2]), y: Number(m[3]), z: Number(m[4]) });
  assert.ok(frames.length >= 4, `lighting keyframes found: ${JSON.stringify(frames)}`);
  const morning = frames.find((f) => f.t === 0.25);
  assert.ok(morning, "a morning (sunrise) keyframe exists");
  assert.equal(ws.compassDirection(morning!.x, morning!.z), "east", "the sun comes up in the east");
  assert.ok(morning!.y > 0 && morning!.x > 0, `the morning sun stands above the +x horizon: ${JSON.stringify(morning)}`);
  const evening = frames.find((f) => f.t === 0.75);
  assert.ok(evening, "an evening (sunset) keyframe exists");
  assert.equal(ws.compassDirection(evening!.x, evening!.z), "west", "and goes down in the west");
});
