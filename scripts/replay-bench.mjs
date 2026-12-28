#!/usr/bin/env node
// Benchmark: jumping anywhere in a 5,000-step history takes under a second, and the
// database size for it is written down here. Runs against its own scratch database file
// (never the real data/world.db, and never dispatches any real agent) - a synthetic
// bench, not real play.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-bench-"));
const dbPath = path.join(scratchDir, "bench.db");
process.env.WORLD_DB_PATH = dbPath;
process.env.WORLD_DATA_DIR = scratchDir;

const { createAgent } = await import(path.join(REPO_ROOT, "dist/auth.js"));
const { initPhysics } = await import(path.join(REPO_ROOT, "dist/physics.js"));
const ws = await import(path.join(REPO_ROOT, "dist/world-state.js"));
const read = await import(path.join(REPO_ROOT, "dist/replay-read.js"));
const { db } = await import(path.join(REPO_ROOT, "dist/db.js"));

await initPhysics();

const TARGET_STEPS = Number(process.argv[2] || 5000);
const AGENT_COUNT = 6;

const agents = Array.from({ length: AGENT_COUNT }, (_, i) => createAgent({ name: `bench-agent-${i}` }).agent);
ws.openRound(TARGET_STEPS * 2);

console.log(`Running actions until step >= ${TARGET_STEPS}...`);
const verbs = ["move", "turn", "chat", "place", "push", "remove"];
const started = Date.now();
let i = 0;
function lastStep() {
  return (db.prepare("SELECT MAX(id) as m FROM action_log").get()).m ?? 0;
}
while (lastStep() < TARGET_STEPS) {
  const agent = agents[i % agents.length];
  const verb = verbs[i % verbs.length];
  try {
    if (verb === "move") ws.doMove(agent, i % 2 === 0 ? "forward" : "backward", 1);
    else if (verb === "turn") ws.doTurn(agent, 20);
    else if (verb === "chat") ws.doChat(agent, agent.name, `bench message ${i}`);
    else if (verb === "place") ws.doPlace(agent, i % 2 === 0 ? "box" : "sphere", { x: 0.5, y: 0.5, z: 0.5 }, "#3366cc", 2);
    else if (verb === "push") {
      const anyBody = db.prepare("SELECT id FROM bodies WHERE kind != 'agent' AND alive = 1 ORDER BY RANDOM() LIMIT 1").get();
      if (anyBody) ws.doPush(agent, anyBody.id, "forward", 3);
    } else if (verb === "remove") {
      const mine = db.prepare("SELECT id FROM bodies WHERE owner_agent_id = ? AND kind != 'agent' AND alive = 1 LIMIT 1").get(agent.id);
      if (mine) ws.doRemove(agent, mine.id);
    }
  } catch {
    // round budget edges or nothing eligible to push/remove - fine for a bench, not
    // every iteration needs to succeed
  }
  i++;
}
const genMs = Date.now() - started;
const finalStep = lastStep();
console.log(`Generated ${finalStep} steps in ${genMs}ms (${i} attempted actions).`);

// Fold the WAL back into the main file before measuring, so the reported size is the
// real at-rest figure rather than however much happened to still be sitting in the WAL.
db.pragma("wal_checkpoint(TRUNCATE)");
const dbSizeBytes = fs.statSync(dbPath).size;
console.log(`Database file size at rest (WAL checkpointed): ${dbSizeBytes} bytes (${(dbSizeBytes / 1024 / 1024).toFixed(2)} MiB) for ${finalStep} steps (~${Math.round(dbSizeBytes / finalStep)} bytes/step)`);

// Jump to 30 random steps across the whole range (plus the very first and very last)
// and time each reconstruction.
const samples = [1, finalStep];
for (let s = 0; s < 30; s++) samples.push(1 + Math.floor(Math.random() * finalStep));

const timings = [];
for (const step of samples) {
  const t0 = process.hrtime.bigint();
  const state = read.reconstructAt(step);
  const t1 = process.hrtime.bigint();
  const ms = Number(t1 - t0) / 1e6;
  timings.push(ms);
  if (state.step !== Math.max(0, step)) throw new Error(`reconstructAt(${step}) returned step ${state.step}`);
}
timings.sort((a, b) => a - b);
const max = timings[timings.length - 1];
const avg = timings.reduce((a, b) => a + b, 0) / timings.length;
const p50 = timings[Math.floor(timings.length / 2)];
console.log(`Reconstruction timing over ${timings.length} random jumps: min=${timings[0].toFixed(2)}ms p50=${p50.toFixed(2)}ms max=${max.toFixed(2)}ms`);
console.log(max < 1000 ? "PASS: every jump completed in under 1 second." : "FAIL: at least one jump took over 1 second.");

fs.rmSync(scratchDir, { recursive: true, force: true });
process.exit(max < 1000 ? 0 : 1);
