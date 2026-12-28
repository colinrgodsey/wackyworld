// recording primitives. world-state.ts calls
// into this for the pieces that don't need to know about bodies/chat specifically -
// what server version and world rules to stamp on a step, and writing a periodic full
// snapshot. The before/after diffing itself lives in world-state.ts, next to the
// `bodies`/`chat_log` schema knowledge it needs.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { db } from "./db.js";
import {
  REPO_ROOT,
  ACTIONS_PER_ROUND,
  MAX_SHAPE_SIZE,
  MAX_OBJECTS_PER_AGENT,
  SPACE_MAX_SPOTS,
  SPACE_PRICE_LOGS,
  SPACE_SPOTS_PER_PURCHASE,
  MAX_CHAT_LENGTH,
  MODEL_MAX_BYTES,
  MODEL_MAX_TRIANGLES,
  MODEL_MAX_PER_AGENT,
  MODEL_MAX_TEXTURE_PX,
  MODEL_MAX_PLACED_SIZE,
  ISLAND_RADIUS,
  FALL_RESPAWN_Y,
  ROUNDS_PER_DAY,
} from "./config.js";
import { LANDSCAPE_VERSION } from "./terrain.js";

function computeServerVersion(): string {
  let version = "unknown";
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version?: string };
    version = pkg.version ?? "unknown";
  } catch {
    // leave "unknown" - package.json should always be readable in practice, but a step
    // must never fail to record just because this couldn't be determined
  }
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    if (sha) version += `+${sha}`;
  } catch {
    // no git binary, or this checkout isn't a git repo (e.g. a packaged deploy) - the
    // version alone is still recorded
  }
  return version;
}

// Computed once per process, not per step: the server doesn't change its own code
// while running, and re-shelling out to git on every single action would be wasteful.
export const SERVER_VERSION = computeServerVersion();

// "World rules at each step are recorded, since agents will change the code" - the
// limits/physics constants that shape what a recorded action was allowed to do, so a
// step from before a rule changed still makes sense when read back later.
export const WORLD_RULES_JSON = JSON.stringify({
  actionsPerRound: ACTIONS_PER_ROUND,
  maxShapeSize: MAX_SHAPE_SIZE,
  maxObjectsPerAgent: MAX_OBJECTS_PER_AGENT, // the spots every agent starts with
  spaceSpotsPerPurchase: SPACE_SPOTS_PER_PURCHASE,
  spacePriceLogs: SPACE_PRICE_LOGS,
  spaceMaxSpots: SPACE_MAX_SPOTS,
  maxChatLength: MAX_CHAT_LENGTH,
  modelMaxBytes: MODEL_MAX_BYTES,
  modelMaxTriangles: MODEL_MAX_TRIANGLES,
  modelMaxPerAgent: MODEL_MAX_PER_AGENT,
  modelMaxTexturePx: MODEL_MAX_TEXTURE_PX,
  modelMaxPlacedSize: MODEL_MAX_PLACED_SIZE,
  islandRadius: ISLAND_RADIUS,
  fallRespawnY: FALL_RESPAWN_Y,
  landscapeVersion: LANDSCAPE_VERSION,
  roundsPerDay: ROUNDS_PER_DAY,
});

export const SNAPSHOT_EVERY_N_STEPS = 200;

/** Writes a full snapshot of every body (alive and dead) for this step, if due - "every
 * 200 steps, so jumping to any point is quick." Called from inside the same recorded
 * transaction as the step itself. */
export function snapshotIfDue(step: number, bodies?: unknown[], licences?: unknown[], payments?: unknown[]): void {
  if (step % SNAPSHOT_EVERY_N_STEPS !== 0) return;
  // The caller may hand in the body snapshot as of this exact step (runRecordedAction
  // does, once a transaction has several logged steps in a row) - otherwise read the
  // table's current contents, same as before.
  const rows = bodies ?? db.prepare("SELECT * FROM bodies").all();
  // Licences ride along: a playback jump needs the
  // licence rows as of the snapshot step too, not just the bodies.
  const licenceRows = licences ?? db.prepare("SELECT * FROM licences").all();
  // The money ledger too: the payments as of this step.
  const paymentRows = payments ?? db.prepare("SELECT * FROM payments").all();
  db.prepare(
    "INSERT OR IGNORE INTO replay_snapshots (step, at, bodies_json, licences_json, payments_json) VALUES (?, ?, ?, ?, ?)",
  ).run(
    step,
    Date.now(),
    JSON.stringify(rows),
    JSON.stringify(licenceRows),
    JSON.stringify(paymentRows),
  );
}
