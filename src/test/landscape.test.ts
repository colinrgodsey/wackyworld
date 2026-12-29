import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-landscape-test-"));

const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const read = await import("../replay-read.js");
const {
  terrainHeightAt,
  isOnIsland,
  nearestNamedPlace,
  buildTerrainPayload,
  terrainProps,
  LANDSCAPE_VERSION,
  MEADOW_RADIUS,
  POND_WATER_Y,
} = await import("../terrain.js");

await initPhysics();

function walkToward(agent: ReturnType<typeof createAgent>["agent"], targetX: number, targetZ: number, maxSteps = 45) {
  let body = ws.agentBody(agent.id)!;
  let stuckSteps = 0;
  for (let i = 0; i < maxSteps; i++) {
    const dx = targetX - body.x;
    const dz = targetZ - body.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 2.2) return body;
    const desiredYaw = Math.atan2(dx, dz);
    let deltaDeg = ((desiredYaw - body.yaw) * 180) / Math.PI;
    while (deltaDeg > 180) deltaDeg -= 360;
    while (deltaDeg < -180) deltaDeg += 360;
    if (Math.abs(deltaDeg) > 4) {
      ws.doTurn(agent, deltaDeg);
    }
    const prevX = body.x;
    const prevZ = body.z;
    ws.doMove(agent, "forward", Math.min(5, Math.max(1.2, dist)));
    body = ws.agentBody(agent.id)!;
    // Never sink below ground at current (x, z)
    if (isOnIsland(body.x, body.z)) {
      const groundY = terrainHeightAt(body.x, body.z);
      const footY = body.y - body.size_y / 2;
      assert.ok(
        footY >= groundY - 0.35,
        `agent sank into ground at (${body.x.toFixed(1)}, ${body.z.toFixed(1)}): footY=${footY.toFixed(2)}, groundY=${groundY.toFixed(2)}`,
      );
    }
    const moved = Math.hypot(body.x - prevX, body.z - prevZ);
    if (moved < 0.15) stuckSteps++;
    else stuckSteps = 0;
    assert.ok(stuckSteps < 3, `agent got stuck near (${body.x.toFixed(1)}, ${body.z.toFixed(1)}) moving toward (${targetX.toFixed(1)}, ${targetZ.toFixed(1)})`);
  }
  return body;
}

test("an agent walks from the meadow up the hill, through the pond, and off the edge without getting stuck or sinking", () => {
  const { agent } = createAgent({ name: "walker" });
  ws.openRound(400);
  ws.doTurn(agent, 0);
  // Start cleanly in the middle of the meadow
  db.prepare("UPDATE bodies SET x=0, y=0.9, z=0, yaw=0 WHERE agent_id=?").run(agent.id);
  assert.equal(nearestNamedPlace(0, 0), "the meadow");

  // 1. Walk up the hill (35 deg, r=55)
  const hillAngle = (35 * Math.PI) / 180;
  const hillX = Math.cos(hillAngle) * 55;
  const hillZ = Math.sin(hillAngle) * 55;
  const atHill = walkToward(agent, hillX, hillZ, 35);
  assert.equal(nearestNamedPlace(atHill.x, atHill.z), "the hill", `expected to reach the hill, ended at (${atHill.x.toFixed(1)}, ${atHill.z.toFixed(1)})`);
  assert.ok(atHill.y - atHill.size_y / 2 > 2.5, `expected agent elevated on the hill, got footY=${(atHill.y - atHill.size_y / 2).toFixed(2)}`);

  // 2. Walk down and across to the pond floor (125 deg, r=52)
  const pondAngle = (125 * Math.PI) / 180;
  const pondX = Math.cos(pondAngle) * 52;
  const pondZ = Math.sin(pondAngle) * 52;
  const atPond = walkToward(agent, pondX, pondZ, 45);
  assert.equal(nearestNamedPlace(atPond.x, atPond.z), "the pond", `expected to reach the pond, ended at (${atPond.x.toFixed(1)}, ${atPond.z.toFixed(1)})`);
  assert.ok(atPond.y - atPond.size_y / 2 < POND_WATER_Y, `expected agent wading below water level (${POND_WATER_Y}), got footY=${(atPond.y - atPond.size_y / 2).toFixed(2)}`);

  // 3. Walk out of the pond past the island edge -> fall-respawn back to the meadow
  const edgeAngle = (170 * Math.PI) / 180;
  const beforeFallRespawns = (db.prepare("SELECT COUNT(*) c FROM action_log WHERE verb='fall-respawn' AND agent_id=?").get(agent.id) as { c: number }).c;
  const edgeX = Math.cos(edgeAngle) * 68;
  const edgeZ = Math.sin(edgeAngle) * 68;
  let fell = false;
  for (let i = 0; i < 30; i++) {
    const b = ws.agentBody(agent.id)!;
    const desiredYaw = Math.atan2(edgeX - b.x, edgeZ - b.z);
    let deltaDeg = ((desiredYaw - b.yaw) * 180) / Math.PI;
    while (deltaDeg > 180) deltaDeg -= 360;
    while (deltaDeg < -180) deltaDeg += 360;
    if (Math.abs(deltaDeg) > 4) ws.doTurn(agent, deltaDeg);
    ws.doMove(agent, "forward", 5);
    const afterFallRespawns = (db.prepare("SELECT COUNT(*) c FROM action_log WHERE verb='fall-respawn' AND agent_id=?").get(agent.id) as { c: number }).c;
    if (afterFallRespawns > beforeFallRespawns) {
      fell = true;
      break;
    }
  }
  assert.ok(fell, "expected agent walking past the island edge to fall off and respawn");
  const respawned = ws.agentBody(agent.id)!;
  assert.equal(nearestNamedPlace(respawned.x, respawned.z), "the meadow", "respawn should return agent to the meadow");
});

test("a stack of five boxes stands on the meadow", () => {
  const { agent } = createAgent({ name: "stacker" });
  ws.openRound(50);
  ws.doTurn(agent, 0);
  db.prepare("UPDATE bodies SET x=5, y=0.9, z=5, yaw=0 WHERE agent_id=?").run(agent.id);

  const boxIds: number[] = [];
  for (let i = 0; i < 5; i++) {
    ws.doPlace(agent, "box", { x: 1, y: 1, z: 1 }, "#cc6633", 3);
    const row = db.prepare("SELECT id FROM bodies WHERE owner_agent_id=? AND kind='box' ORDER BY id DESC LIMIT 1").get(agent.id) as { id: number };
    boxIds.push(row.id);
  }

  const boxes = db
    .prepare(`SELECT id, x, y, z, alive FROM bodies WHERE id IN (${boxIds.join(",")}) ORDER BY y ASC`)
    .all() as Array<{ id: number; x: number; y: number; z: number; alive: number }>;

  assert.equal(boxes.length, 5);
  for (let i = 0; i < 5; i++) {
    assert.equal(boxes[i].alive, 1, `box ${i + 1} should still be alive`);
    const expectedY = i + 0.5;
    assert.ok(
      Math.abs(boxes[i].y - expectedY) < 0.12,
      `box ${i + 1} expected at y≈${expectedY}, got y=${boxes[i].y.toFixed(3)}`,
    );
    assert.ok(
      Math.hypot(boxes[i].x - 5, boxes[i].z - 8) < 0.2,
      `box ${i + 1} drifted horizontally to (${boxes[i].x.toFixed(2)}, ${boxes[i].z.toFixed(2)})`,
    );
  }
});

test("a ball rolls down the hill", () => {
  const { agent } = createAgent({ name: "roller" });
  ws.openRound(50);
  ws.doTurn(agent, 0);

  // Stand near the hill top facing down-slope (toward center) and place a ball ahead on the slope
  const hillAngle = (35 * Math.PI) / 180;
  const standR = 57;
  const standX = Math.cos(hillAngle) * standR;
  const standZ = Math.sin(hillAngle) * standR;
  const yawInward = Math.atan2(-standX, -standZ);
  db.prepare("UPDATE bodies SET x=?, y=?, z=?, yaw=? WHERE agent_id=?").run(
    standX,
    terrainHeightAt(standX, standZ) + 0.9,
    standZ,
    yawInward,
    agent.id,
  );

  // Place ball 3m down-slope (r≈54, where hill slope is steepest)
  const startR = standR - 3;
  const startX = Math.cos(hillAngle) * startR;
  const startZ = Math.sin(hillAngle) * startR;
  const startGroundY = terrainHeightAt(startX, startZ);

  ws.doPlace(agent, "sphere", { x: 1, y: 1, z: 1 }, "#e04433", 3);
  const step = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number }).m;
  const ball = db
    .prepare("SELECT id, x, y, z, alive FROM bodies WHERE owner_agent_id=? AND kind='sphere' ORDER BY id DESC LIMIT 1")
    .get(agent.id) as { id: number; x: number; y: number; z: number; alive: number };

  assert.equal(ball.alive, 1, "ball should stay on the island");
  const endR = Math.hypot(ball.x, ball.z);
  assert.ok(
    endR < startR - 4,
    `expected ball to roll down the hill toward the meadow: startR=${startR.toFixed(1)}, endR=${endR.toFixed(1)}`,
  );
  assert.ok(
    ball.y < startGroundY - 1.5,
    `expected ball elevation to drop significantly: startGroundY=${startGroundY.toFixed(2)}, endY=${ball.y.toFixed(2)}`,
  );
  const paths = read.pathsForStep(step);
  assert.ok((paths[ball.id]?.length ?? 0) >= 3, `expected multi-point rolling path, got ${paths[ball.id]?.length ?? 0}`);
});

test("pond: an object placed over the pond sinks through the water to rest on its solid floor", () => {
  const { agent } = createAgent({ name: "sinker" });
  ws.openRound(20);
  ws.doTurn(agent, 0);
  const pondAngle = (125 * Math.PI) / 180;
  const standX = Math.cos(pondAngle) * 49;
  const standZ = Math.sin(pondAngle) * 49;
  const yawOutward = Math.atan2(Math.cos(pondAngle), Math.sin(pondAngle));
  db.prepare("UPDATE bodies SET x=?, y=?, z=?, yaw=? WHERE agent_id=?").run(
    standX,
    terrainHeightAt(standX, standZ) + 0.9,
    standZ,
    yawOutward,
    agent.id,
  );

  ws.doPlace(agent, "box", { x: 0.6, y: 0.6, z: 0.6 }, "#4488cc", 3);
  const box = db
    .prepare("SELECT x, y, z, alive FROM bodies WHERE owner_agent_id=? AND kind='box' ORDER BY id DESC LIMIT 1")
    .get(agent.id) as { x: number; y: number; z: number; alive: number };

  assert.equal(box.alive, 1);
  const floorY = terrainHeightAt(box.x, box.z);
  assert.ok(floorY < POND_WATER_Y, `expected spot inside pond basin, got floorY=${floorY}`);
  assert.ok(Math.abs(box.y - (floorY + 0.3)) < 0.15, `expected box resting on pond floor (${(floorY + 0.3).toFixed(2)}), got y=${box.y.toFixed(2)}`);
});

test("starting places are spread around the meadow, facing its middle, and scenery never lives in bodies", () => {
  const angles: number[] = [];
  for (let i = 0; i < 6; i++) {
    const { agent } = createAgent({ name: `spawn-face-${i}` });
    const b = ws.ensureBody(agent);
    const r = Math.hypot(b.x, b.z);
    assert.ok(r > 10 && r < MEADOW_RADIUS, `spawn r=${r} should sit comfortably on the meadow ring`);
    assert.equal(terrainHeightAt(b.x, b.z), 0);
    const expectedYaw = Math.atan2(-b.x, -b.z);
    const diff = Math.atan2(Math.sin(b.yaw - expectedYaw), Math.cos(b.yaw - expectedYaw));
    assert.ok(Math.abs(diff) < 1e-6, `spawn yaw should face center (0,0), diff=${diff}`);
    angles.push(Math.atan2(b.z, b.x));
  }
  // Scenery props exist but are never rows in bodies
  const props = terrainProps();
  assert.ok(props.some((p) => p.kind === "tree"));
  assert.ok(props.some((p) => p.kind === "rock"));
  const sceneryBodies = db.prepare("SELECT COUNT(*) c FROM bodies WHERE kind IN ('tree', 'rock')").get() as { c: number };
  assert.equal(sceneryBodies.c, 0);
});

test("replay keeps landscapeVersion with each step and preserves older versions when reconstructing the past", () => {
  const { agent } = createAgent({ name: "ver-tester" });
  ws.openRound(20);
  ws.doTurn(agent, 15);
  const liveStep = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number }).m;
  const row = db.prepare("SELECT world_rules FROM action_log WHERE id = ?").get(liveStep) as { world_rules: string };
  const rules = JSON.parse(row.world_rules);
  assert.equal(rules.landscapeVersion, LANDSCAPE_VERSION);

  const reconLive = read.reconstructAt(liveStep);
  assert.equal(reconLive.landscapeVersion, LANDSCAPE_VERSION);

  // Simulate a historical step recorded under landscapeVersion 0 (legacy bare 10m disc).
  const oldInfo = db
    .prepare("INSERT INTO action_log (agent_id, verb, detail, server_version, world_rules, at) VALUES (?, 'turn', '{}', '0.1.0', ?, ?)")
    .run(agent.id, JSON.stringify({ islandRadius: 10, landscapeVersion: 0 }), Date.now());
  const oldStep = Number(oldInfo.lastInsertRowid);
  const reconOld = read.reconstructAt(oldStep);
  assert.equal(reconOld.landscapeVersion, 0);

  const v0 = buildTerrainPayload(0);
  const v1 = buildTerrainPayload(1);
  assert.equal(v0.islandRadius, 10);
  assert.equal(v0.props.length, 0);
  assert.equal(v1.islandRadius, 60);
  assert.ok(v1.topMesh.indices.length > 1000);
  assert.ok(v1.undersideMesh.indices.length > 500);
  assert.ok(v1.pondWaterMesh && v1.pondWaterMesh.indices.length > 20);
  assert.ok(v1.undersideRocks.length >= 5);
  assert.equal(v1.places.length, 6);
  assert.ok(v1.flatArea.flatFraction >= 0.5);
});

test("CLI bin/world.mjs look prints the nearest named place from body.message alongside the word list", async () => {
  const srv = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/act") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          message: "looked (near the hill)",
          wordList: ["a #cc6633 box, 3m away, made by alice"],
          changesSinceYourLastAction: [],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address() as { port: number };
  try {
    const { stdout: out } = await execFileAsync(process.execPath, [path.resolve("bin/world.mjs"), "look"], {
      env: { ...process.env, WORLD_URL: `http://127.0.0.1:${addr.port}`, WORLD_TOKEN: "test-token" },
      encoding: "utf8",
    });
    assert.ok(out.includes("looked (near the hill)"), `expected named place in look output, got: ${JSON.stringify(out)}`);
    assert.ok(out.includes("- a #cc6633 box, 3m away, made by alice"), `expected word list in look output, got: ${JSON.stringify(out)}`);
  } finally {
    srv.close();
  }
});
