import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-look-height-"));

const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const { terrainHeightAt } = await import("../terrain.js");

await initPhysics();

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const WORLD_BIN = path.join(REPO_ROOT, "bin", "world.mjs");
const SKILL_PATH = path.join(REPO_ROOT, "skills", "wackyworld", "SKILL.md");

let seq = 0;
function resetWorld() {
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
  ]) {
    db.prepare(`DELETE FROM ${t}`).run();
  }
}

function lookerAt(agentId: number, x: number, z: number, targetX: number, targetZ: number, extraY = 0) {
  const yaw = Math.atan2(targetX - x, targetZ - z);
  const y = terrainHeightAt(x, z) + 0.9 + extraY;
  db.prepare("UPDATE bodies SET x = ?, y = ?, z = ?, yaw = ? WHERE agent_id = ?").run(x, y, z, yaw, agentId);
}

test("small thing on flat grass is never described as down (near, far, from a hill, or looking up from below)", () => {
  resetWorld();
  const { agent } = createAgent({ name: `flat-looker-${++seq}` });
  ws.openRound(40);
  ws.ensureBodyRecorded(agent);

  // Place a small 0.25m-tall box (like a low gift-pile) on flat grass near the hill foot.
  const tx = 30;
  const tz = 21;
  lookerAt(agent.id, tx, tz - 2, tx, tz);
  ws.doPlace(agent, "box", { x: 1.3, y: 0.25, z: 0.9 }, "#cc5533", 2);
  const smallBox = db
    .prepare("SELECT * FROM bodies WHERE owner_agent_id = ? AND kind = 'box' ORDER BY id DESC LIMIT 1")
    .get(agent.id) as { id: number; x: number; y: number; z: number };

  // 1. Near (2m away on flat meadow)
  lookerAt(agent.id, smallBox.x, smallBox.z - 2, smallBox.x, smallBox.z);
  const nearLine = ws.lookWordList(agent).find((l) => l.includes(`#${smallBox.id}`))!;
  assert.ok(nearLine, "small box visible from 2m");
  assert.ok(!nearLine.includes("down") && !nearLine.includes("up") && !nearLine.includes("off the ground"), nearLine);

  // 2. Far (20m away on flat meadow)
  lookerAt(agent.id, smallBox.x - 20, smallBox.z, smallBox.x, smallBox.z);
  const farLine = ws.lookWordList(agent).find((l) => l.includes(`#${smallBox.id}`))!;
  assert.ok(farLine, "small box visible from 20m");
  assert.ok(!farLine.includes("down") && !farLine.includes("up") && !farLine.includes("off the ground"), farLine);

  // 3. Up on the hill looking down at the flat meadow box (hill at 35 deg, r=54 -> height ~4.4m)
  const hillTheta = (35 * Math.PI) / 180;
  const hx = Math.cos(hillTheta) * 54;
  const hz = Math.sin(hillTheta) * 54;
  assert.ok(terrainHeightAt(hx, hz) > 3.5, "viewer really is up on the hill");
  lookerAt(agent.id, hx, hz, smallBox.x, smallBox.z);
  const fromHillLine = ws.lookWordList(agent).find((l) => l.includes(`#${smallBox.id}`))!;
  assert.ok(fromHillLine, "small box visible from the hill");
  assert.ok(
    !fromHillLine.includes("down") && !fromHillLine.includes("up") && !fromHillLine.includes("off the ground"),
    fromHillLine,
  );

  // 4. Below the hill looking up at a small box resting on the hill itself
  const hillBoxTheta = (35 * Math.PI) / 180;
  const bx = Math.cos(hillBoxTheta) * 53;
  const bz = Math.sin(hillBoxTheta) * 53;
  lookerAt(agent.id, Math.cos(hillBoxTheta) * 51, Math.sin(hillBoxTheta) * 51, bx, bz);
  ws.doPlace(agent, "box", { x: 0.6, y: 0.3, z: 0.6 }, "#3399aa", 2);
  const hillBox = db
    .prepare("SELECT * FROM bodies WHERE owner_agent_id = ? AND kind = 'box' ORDER BY id DESC LIMIT 1")
    .get(agent.id) as { id: number; x: number; y: number; z: number };
  assert.ok(terrainHeightAt(hillBox.x, hillBox.z) > 2.5, "box settled up on the hill");

  // Stand on the flat meadow (height 0) looking up at the hill box
  lookerAt(agent.id, Math.cos(hillBoxTheta) * 38, Math.sin(hillBoxTheta) * 38, hillBox.x, hillBox.z);
  const fromBelowLine = ws.lookWordList(agent).find((l) => l.includes(`#${hillBox.id}`))!;
  assert.ok(fromBelowLine, "hill box visible from flat meadow below");
  assert.ok(
    !fromBelowLine.includes("down") && !fromBelowLine.includes("up") && !fromBelowLine.includes("off the ground"),
    fromBelowLine,
  );
});

test("things resting on sloping ground (hill, pond slope, beach) count as on the ground", () => {
  resetWorld();
  const { agent } = createAgent({ name: `slope-looker-${++seq}` });
  ws.openRound(40);
  ws.ensureBodyRecorded(agent);

  const spots: Array<{ label: string; deg: number; r: number; kind: "box" | "sign"; size?: { x: number; y: number; z: number } }> = [
    { label: "hill-steep-box", deg: 25, r: 52, kind: "box", size: { x: 1, y: 1, z: 1 } },
    { label: "hill-steep-wide-box", deg: 35, r: 50, kind: "box", size: { x: 3, y: 1, z: 3 } },
    { label: "hill-steep-sign", deg: 45, r: 54, kind: "sign" },
    { label: "pond-slope-box", deg: 120, r: 48, kind: "box", size: { x: 1.5, y: 0.8, z: 1.5 } },
    { label: "pond-floor-box", deg: 130, r: 52, kind: "box", size: { x: 1, y: 1, z: 1 } },
    { label: "beach-taper-box", deg: 170, r: 52, kind: "box", size: { x: 1.2, y: 0.6, z: 1.2 } },
  ];

  for (const spot of spots) {
    const th = (spot.deg * Math.PI) / 180;
    const tx = Math.cos(th) * spot.r;
    const tz = Math.sin(th) * spot.r;
    const ax = Math.cos(th) * (spot.r - 3);
    const az = Math.sin(th) * (spot.r - 3);
    lookerAt(agent.id, ax, az, tx, tz);
    if (spot.kind === "sign") {
      ws.doSign(agent, "hilltop", 3);
    } else {
      ws.doPlace(agent, "box", spot.size!, "#4488cc", 3);
    }
    const placed = db
      .prepare("SELECT * FROM bodies WHERE owner_agent_id = ? AND kind != 'agent' ORDER BY id DESC LIMIT 1")
      .get(agent.id) as { id: number; x: number; y: number; z: number };

    lookerAt(agent.id, placed.x - 5 * Math.cos(th), placed.z - 5 * Math.sin(th), placed.x, placed.z);
    const line = ws.lookWordList(agent).find((l) => l.includes(`#${placed.id}`))!;
    assert.ok(line, `${spot.label}: expected placed body in view`);
    assert.ok(
      !line.includes("off the ground") && !line.includes("m up") && !line.includes("m down"),
      `${spot.label} should count as on the ground: ${line}`,
    );
  }
});

test("stacked objects report height of bottom above ground and keep on top of", () => {
  resetWorld();
  const { agent } = createAgent({ name: `stack-looker-${++seq}` });
  ws.openRound(40);
  ws.ensureBodyRecorded(agent);

  lookerAt(agent.id, 0, 0, 0, 3);
  ws.doPlace(agent, "box", { x: 2, y: 1.5, z: 2 }, "#aa4422", 3);
  const b1 = db.prepare("SELECT * FROM bodies WHERE kind = 'box' ORDER BY id DESC LIMIT 1").get() as { id: number };
  ws.doPlace(agent, "box", { x: 1.5, y: 2.0, z: 1.5 }, "#228844", 3);
  const b2 = db.prepare("SELECT * FROM bodies WHERE kind = 'box' ORDER BY id DESC LIMIT 1").get() as { id: number };
  ws.doPlace(agent, "box", { x: 1.0, y: 1.2, z: 1.0 }, "#2244aa", 3);
  const b3 = db.prepare("SELECT * FROM bodies WHERE kind = 'box' ORDER BY id DESC LIMIT 1").get() as { id: number };

  const lines = ws.lookWordList(agent);
  const l1 = lines.find((l) => l.includes(`#${b1.id}`))!;
  const l2 = lines.find((l) => l.includes(`#${b2.id}`))!;
  const l3 = lines.find((l) => l.includes(`#${b3.id}`))!;

  assert.ok(!l1.includes("off the ground") && !l1.includes("on top of"), l1);
  assert.ok(l2.includes("1.5m off the ground, on top of a #aa4422 box"), l2);
  assert.ok(l3.includes("3.5m off the ground, on top of a #228844 box"), l3);
});

test("push follows world axes regardless of agent facing, and skill + CLI help document it", () => {
  resetWorld();
  const { agent } = createAgent({ name: `push-tester-${++seq}` });
  ws.openRound(40);
  ws.ensureBodyRecorded(agent);

  // Place a box at origin on flat grass, then face the agent in a rotated direction (yaw = 90 deg)
  lookerAt(agent.id, 0, -3, 0, 0);
  ws.doPlace(agent, "box", { x: 1, y: 1, z: 1 }, "#ddaa22", 3);
  const box = db.prepare("SELECT * FROM bodies WHERE kind = 'box' ORDER BY id DESC LIMIT 1").get() as { id: number };

  // Face +x (yaw = pi/2) so agent's own forward (+x) differs from world forward (+z).
  db.prepare("UPDATE bodies SET yaw = ? WHERE agent_id = ?").run(Math.PI / 2, agent.id);

  const cases: Array<{ dir: "forward" | "backward" | "left" | "right"; axis: "x" | "z"; sign: 1 | -1 }> = [
    { dir: "forward", axis: "z", sign: 1 },
    { dir: "backward", axis: "z", sign: -1 },
    { dir: "left", axis: "x", sign: 1 },
    { dir: "right", axis: "x", sign: -1 },
  ];

  for (const c of cases) {
    db.prepare("UPDATE bodies SET x = 0, y = 0.5, z = 0, vx = 0, vy = 0, vz = 0 WHERE id = ?").run(box.id);
    ws.doPush(agent, box.id, c.dir, 4);
    const after = db.prepare("SELECT x, z FROM bodies WHERE id = ?").get(box.id) as { x: number; z: number };
    const delta = c.axis === "x" ? after.x : after.z;
    const other = c.axis === "x" ? after.z : after.x;
    assert.ok(delta * c.sign > 0.2, `push ${c.dir} should move along ${c.sign > 0 ? "+" : "-"}${c.axis}, got (${after.x}, ${after.z})`);
    assert.ok(Math.abs(other) < 0.05, `push ${c.dir} should stay on ${c.axis} axis, got (${after.x}, ${after.z})`);
  }

  // CLI help documents push world-axis directions
  const noArgs = spawnSync(process.execPath, [WORLD_BIN], { encoding: "utf8" });
  assert.equal(noArgs.status, 2);
  assert.match(noArgs.stderr, /forward=\+z.*backward=-z.*left=\+x.*right=-x/);

  const pushHelp = spawnSync(process.execPath, [WORLD_BIN, "push", "--help"], { encoding: "utf8" });
  assert.equal(pushHelp.status, 0);
  assert.match(pushHelp.stdout, /world axes/);
  assert.match(pushHelp.stdout, /forward=\+z.*backward=-z.*left=\+x.*right=-x/);

  // Skill text documents ground-relative heights and push world-axis directions
  const skill = fs.readFileSync(SKILL_PATH, "utf8");
  assert.match(skill, /height off the ground/i);
  assert.match(skill, /push.*world axes/i);
  assert.match(skill, /forward.*`?\+z`?/i);
  assert.match(skill, /backward.*`?-z`?/i);
  assert.match(skill, /left.*`?\+x`?/i);
  assert.match(skill, /right.*`?-x`?/i);
});
