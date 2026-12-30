import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

// Set before any import that loads config/db, or the real data/world.db is opened.
process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-own-body-"));
process.on("exit", () => fs.rmSync(process.env.WORLD_DATA_DIR as string, { recursive: true, force: true }));

const { createAgent } = await import("../auth.js");
const ws = await import("../world-state.js");
const { db } = await import("../db.js");

test("body --own returns a bust-wearer to their bust and resets the body", () => {
  const agent = createAgent({ name: "own-bust", bustModel: "example.glb", color: "#8855cc" }).agent;
  ws.openRound(90);
  ws.doBody(agent, "capsule", 1, "#abcdef");
  let body = db.prepare("SELECT * FROM bodies WHERE agent_id = ?").get(agent.id) as any;
  assert.notEqual(body.model_version_id, null, "wearing a shape sets a model version");
  const result = ws.doOwnBody(agent);
  assert.match(result.message, /back to your own body - your example\.glb bust/);
  body = db.prepare("SELECT * FROM bodies WHERE agent_id = ?").get(agent.id) as any;
  assert.equal(body.model_version_id, null);
  assert.deepEqual([body.size_x, body.size_y, body.size_z], [0.8, 1.8, 0.8]);
  assert.equal(body.color, "#8855cc", "colour goes back to the agent's own");
});

test("body --own for an agent who never had a bust says so", () => {
  const agent = createAgent({ name: "own-plain" }).agent;
  ws.doBody(agent, "ball", 1);
  const result = ws.doOwnBody(agent);
  assert.match(result.message, /never had a bust/);
});

test("body changes mention --own", () => {
  const agent = createAgent({ name: "own-mention" }).agent;
  assert.match(ws.doBody(agent, "ball", 1).message, /world body --own/);
});

const runWorld = promisify(execFile);
const WORLD_BIN = new URL("../../bin/world.mjs", import.meta.url).pathname;
const VERBS = [
  "look", "picture", "design", "locate", "move", "turn", "place", "sign", "carry", "put",
  "body", "remove", "push", "respawn", "chat", "who", "inventory", "wallet", "pay", "buy",
  "price", "space", "model", "licence", "swap", "give",
];

test("--help and -h on every command print usage and never reach the server", async () => {
  for (const verb of VERBS) {
    for (const flag of ["--help", "-h"]) {
      const { stdout } = await runWorld(process.execPath, [WORLD_BIN, verb, flag], {
        env: { ...process.env, WORLD_URL: "http://127.0.0.1:9", WORLD_TOKEN: "dummy" },
        timeout: 5000,
      });
      assert.match(stdout, /usage:/, `${verb} ${flag} should print usage`);
    }
  }
  const { stdout } = await runWorld(process.execPath, [WORLD_BIN, "place", "--help"], {
    env: { ...process.env, WORLD_URL: "http://127.0.0.1:9", WORLD_TOKEN: "dummy" },
    timeout: 5000,
  });
  assert.match(stdout, /usage:/);
});
