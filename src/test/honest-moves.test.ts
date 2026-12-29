import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-honest-moves-"));

const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const { terrainHeightAt, terrainProps, islandRadiusAt, distanceToIslandEdge } = await import("../terrain.js");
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
function dist(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}
function body(id: number): any {
  return db.prepare("SELECT * FROM bodies WHERE id = ?").get(id);
}
function putBody(agentId: number, x: number, y: number, z: number, yaw: number): any {
  const b = ws.agentBody(agentId)!;
  db.prepare("UPDATE bodies SET x=?, y=?, z=?, vx=0, vy=0, vz=0, yaw=?, updated_at=? WHERE id=?").run(x, y, z, yaw, Date.now(), b.id);
  return body(b.id);
}
function insertBox(x: number, y: number, z: number, sx: number, sy: number, sz: number, color = "#778899"): any {
  const t = Date.now();
  const info = db
    .prepare(
      `INSERT INTO bodies (kind, owner_agent_id, alive, x, y, z, yaw, size_x, size_y, size_z, color, created_at, updated_at)
       VALUES ('box', NULL, 1, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
    )
    .run(x, y, z, sx, sy, sz, color, t, t);
  return body(Number(info.lastInsertRowid));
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

test("a move with free space ahead gives the real distance, matching where you really end up", () => {
  resetWorld();
  const a = agent("hm-free");
  ws.openRound(50);
  ws.doTurn(a, 0);
  putBody(a.id, 0, 1, 0, 0);
  const before = ws.agentBody(a.id)!;
  const res = ws.doMove(a, "forward", 5);
  const after = ws.agentBody(a.id)!;
  const moved = dist(before, after);
  const m = /^moved forward ([0-9.]+)m$/.exec(res.message);
  assert.ok(m, `plain move message: ${res.message}`);
  assert.ok(Math.abs(Number(m[1]) - moved) <= 0.1, `says ${m[1]}m, really ${moved.toFixed(2)}m`);
});

test("walking into something stops you short and says what: a shape, and a model by name", () => {
  resetWorld();
  const a = agent("hm-into");
  ws.openRound(50);
  ws.doTurn(a, 0);
  putBody(a.id, 0, 1, 0, 0);
  // a box right in the way, 4m ahead
  const wall = insertBox(0, 1, 4, 2, 2, 2, "#112233");
  const before = ws.agentBody(a.id)!;
  const res = ws.doMove(a, "forward", 5);
  const after = ws.agentBody(a.id)!;
  const moved = dist(before, after);
  const m = new RegExp(`^moved forward ([0-9.]+)m - stopped against a #112233 box #${wall.id}$`).exec(res.message);
  assert.ok(m, `blocked move message: ${res.message}`);
  assert.ok(Math.abs(Number(m![1]) - moved) <= 0.1, `says ${m![1]}m, really ${moved.toFixed(2)}m`);
  assert.ok(moved < 5, "it really was stopped short");

  // and a model: named the way look names it, with its #id
  resetWorld();
  const b = agent("hm-model");
  ws.openRound(50);
  ws.doTurn(b, 0);
  putBody(b.id, 0, 1, 0, 0);
  addModel(b, "hm-crate", minimalGlb());
  ws.doPlaceModel(b, "hm-crate", 1, 0, 4);
  const crate = db.prepare("SELECT * FROM bodies WHERE kind = 'model' ORDER BY id DESC LIMIT 1").get() as any;
  const res2 = ws.doMove(b, "forward", 5);
  assert.match(res2.message, new RegExp(`- stopped against hm-crate #${crate.id}$`), res2.message);
});

test("walking along something slides shorter and says what you are against; uphill gives the real distance", () => {
  resetWorld();
  const a = agent("hm-slide");
  ws.openRound(50);
  ws.doTurn(a, 0);
  // a long wall to the right of the path; walk at 30 degrees into it and slide along
  const wall = insertBox(2.2, 1, 0, 2, 2, 14, "#223344");
  putBody(a.id, 0, 1, -3, (30 * Math.PI) / 180);
  const before = ws.agentBody(a.id)!;
  const res = ws.doMove(a, "forward", 5);
  const after = ws.agentBody(a.id)!;
  const moved = dist(before, after);
  const m = /^moved forward ([0-9.]+)m( - stopped against .+)?$/.exec(res.message);
  assert.ok(m, res.message);
  assert.ok(Math.abs(Number(m![1]) - moved) <= 0.1, `says ${m![1]}m, really ${moved.toFixed(2)}m`);
  assert.ok(res.message.includes(`a #223344 box #${wall.id}`), `sliding against the wall is named: ${res.message}`);
  // already against the wall: it still names it, and still tells the real distance
  const again = ws.doMove(a, "forward", 5);
  const afterAgain = ws.agentBody(a.id)!;
  const movedAgain = dist(after, afterAgain);
  const ma = new RegExp(`^moved forward ([0-9.]+)m - stopped against a #223344 box #${wall.id}$`).exec(again.message);
  assert.ok(ma, `second slide: ${again.message}`);
  assert.ok(Math.abs(Number(ma![1]) - movedAgain) <= 0.1, `says ${ma![1]}m, really ${movedAgain.toFixed(2)}m`);

  // uphill: find a slope on the island, face up it, and check the message against reality
  resetWorld();
  const b = agent("hm-hill");
  ws.openRound(50);
  ws.doTurn(b, 0);
  let spot: { x: number; z: number; dx: number; dz: number } | null = null;
  for (let x = -50; x <= 50 && !spot; x += 1) {
    for (let z = -50; z <= 50; z += 1) {
      const h = terrainHeightAt(x, z);
      const hz = terrainHeightAt(x, z + 1);
      const hx = terrainHeightAt(x + 1, z);
      const grade = Math.hypot(hx - h, hz - h);
      if (grade > 0.2 && distanceToIslandEdge(x, z) > 12) {
        const len = Math.hypot(hx - h, hz - h);
        const dx = (hx - h) / len;
        const dz = (hz - h) / len;
        // the climb must stay well inside the island (not walk off the rim)
        if (distanceToIslandEdge(x + dx * 8, z + dz * 8) > 3) {
          spot = { x, z, dx, dz };
          break;
        }
      }
    }
  }
  assert.ok(spot, "the island has a slope to climb");
  const yaw = Math.atan2(spot!.dx, spot!.dz);
  putBody(b.id, spot!.x, terrainHeightAt(spot!.x, spot!.z) + 1, spot!.z, yaw);
  const hb = ws.agentBody(b.id)!;
  const hres = ws.doMove(b, "forward", 5);
  const ha = ws.agentBody(b.id)!;
  const hmoved = dist(hb, ha);
  const hm = /^moved forward ([0-9.]+)m/.exec(hres.message);
  assert.ok(hm, hres.message);
  assert.ok(Math.abs(Number(hm![1]) - hmoved) <= 0.1, `uphill: says ${hm![1]}m, really ${hmoved.toFixed(2)}m`);
  assert.ok(ha.y > hb.y, "it really went uphill");
});

test("walking off the edge still says you fell, and a push tells how far the thing really went", () => {
  resetWorld();
  const a = agent("hm-edge");
  ws.openRound(50);
  ws.doTurn(a, 0);
  putBody(a.id, islandRadiusAt(0) - 1.5, 0, 0, Math.PI / 2);
  const fell = ws.doMove(a, "forward", 5);
  assert.ok(fell.message.includes("fell off the edge and respawned"), fell.message);

  resetWorld();
  const b = agent("hm-push");
  ws.openRound(50);
  ws.doTurn(b, 0);
  putBody(b.id, 0, 1, -4, 0);
  const box = insertBox(0, 1, 0, 2, 2, 2, "#445566");
  const res = ws.doPush(b, box.id, "forward", 8);
  const after = body(box.id);
  const moved = dist(box, after);
  const m = /^pushed it forward ([0-9.]+)m$/.exec(res.message);
  assert.ok(m, `push message: ${res.message}`);
  assert.ok(Math.abs(Number(m![1]) - moved) <= 0.1, `says ${m![1]}m, really ${moved.toFixed(2)}m`);
});

test("a push that is blocked says how far it went and what stopped it", () => {
  resetWorld();
  const a = agent("hm-push-blocked");
  ws.openRound(50);
  ws.doTurn(a, 0);
  putBody(a.id, 0, 1, -2, 0);
  const box = insertBox(0, 1, 0, 2, 2, 2, "#445566");
  const stopper = insertBox(0, 1, 3.2, 2, 2, 2, "#778899");
  const res = ws.doPush(a, box.id, "forward", 8);
  const after = body(box.id);
  const moved = dist(box, after);
  const m = new RegExp(`^pushed it forward ([0-9.]+)m - stopped against a #778899 box #${stopper.id}$`).exec(res.message);
  assert.ok(m, `blocked push message: ${res.message}`);
  assert.ok(Math.abs(Number(m![1]) - moved) <= 0.1, `says ${m![1]}m, really ${moved.toFixed(2)}m`);
});
