import path from "node:path";
import { fileURLToPath } from "node:url";

// This compiled file lives at wackyworld/dist/config.js (tsc's rootDir "src" is
// stripped from the output path, it is NOT dist/src/config.js), so the repo root is
// exactly one level up.
const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, "..");

// ---- Settings ----
// Everything someone running this world at home may want to change is a setting, read
// once at startup from the environment (WORLD_<NAME>) with a sensible default. Code
// keeps reading the constants below, so nothing else has to know they are settings.
function envStr(name: string, fallback: string): string {
  const v = process.env[name];
  return v != null && v !== "" ? v : fallback;
}
/** A whole-number setting. A value that is not a whole number in the allowed range stops
 * the start with a message naming the setting - it never quietly becomes the default. */
function envInt(name: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) throw new Error(`setting ${name} must be a whole number - got "${raw}"`);
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) throw new Error(`setting ${name} is too large - got "${raw}"`);
  if (n < min) throw new Error(`setting ${name} must be at least ${min} - got ${n}`);
  if (n > max) throw new Error(`setting ${name} must be at most ${max} - got ${n}`);
  return n;
}
/** An on/off setting - anything but a plain on or off stops the start and says so. */
function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (["1", "on", "true", "yes"].includes(v)) return true;
  if (["0", "off", "false", "no"].includes(v)) return false;
  throw new Error(`setting ${name} must be on or off - got "${raw}"`);
}

// WORLD_DATA_DIR moves every folder the world writes into (database, renders, uploaded
// models) to a scratch directory instead of the real data/ - the test suite uses it so a
// test run never touches real files.
export const DATA_DIR = envStr("WORLD_DATA_DIR", path.join(REPO_ROOT, "data"));
// WORLD_DB_PATH points at a scratch/in-memory database instead of the real one.
export const DB_PATH = envStr("WORLD_DB_PATH", path.join(DATA_DIR, "world.db"));
export const RENDERS_DIR = envStr("WORLD_RENDERS_DIR", path.join(DATA_DIR, "renders"));
export const WEB_DIR = path.join(REPO_ROOT, "web");
export const TOKENS_DIR = envStr("WORLD_TOKENS_DIR", path.join(REPO_ROOT, "tokens"));

// WORLD_PORT changes the port; WORLD_HOST where it listens. Loopback only by default:
// a world on your own machine is not on the network unless you say so.
export const HTTP_PORT = envInt("WORLD_PORT", 8478, 1, 65535);
export const HTTP_HOST = envStr("WORLD_HOST", "127.0.0.1");
// Host names (besides localhost) the server answers to, comma separated - the name a
// phone or another machine uses to reach it. WORLD_HOST itself is accepted too when it
// is a real address rather than 0.0.0.0/::.
export const ALLOWED_HOSTS = envStr("WORLD_ALLOWED_HOSTS", "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

export const CHROME_PATH = envStr("CHROME_PATH", "/usr/bin/google-chrome");
// Chrome's --no-sandbox is off by default; a container without a working sandbox helper
// turns it on here and gets a plain note in the message if Chrome can't start.
export const CHROME_NO_SANDBOX = envBool("WORLD_CHROME_NO_SANDBOX", false);

// WORLD_ECONOMY=off switches logs, pay and buying space off; building works the same.
export const ECONOMY_ENABLED = envBool("WORLD_ECONOMY", true);

// World shape.
export const ISLAND_RADIUS = 60; // ~120m across
export const FALL_RESPAWN_Y = -5; // below this, an agent (or a pushed object) respawns/is reset
// Metres: `look` warns once the island edge is at least this close.
export const EDGE_WARNING_DISTANCE = 4;
export const SPAWN_Y = 1.0; // bust feet rest roughly this far above local ground height

// Turns. Which verbs are free (look, who, reading chat) is enforced directly in
// server.ts/world-state.ts by which ones call chargeAction, not by a lookup table here.
export const ACTIONS_PER_ROUND = envInt("WORLD_ACTIONS_PER_ROUND", 10);

// Physics settling.
export const PHYSICS_DT = 1 / 60;
export const PHYSICS_MAX_STEPS = 180; // 3s of sim time
export const PHYSICS_SETTLE_VELOCITY = 0.05;

// Limits.
export const MAX_SHAPE_SIZE = envInt("WORLD_MAX_SHAPE_SIZE", 4); // meters, any one dimension
export const MAX_OBJECTS_PER_AGENT = envInt("WORLD_MAX_OBJECTS_PER_AGENT", 25);
export const MAX_CHAT_LENGTH = envInt("WORLD_MAX_CHAT_LENGTH", 500);
// How far a push reaches, in metres: the pusher's body must be this close to the thing.
export const PUSH_MAX_DISTANCE = envInt("WORLD_PUSH_MAX_DISTANCE", 6);

export const RENDER_WIDTH = 960;
export const RENDER_HEIGHT = 540;
// `world picture --up/--down` tilts the camera at most this many degrees either way.
export const PICTURE_MAX_PITCH_DEGREES = 80;

// ---- Models ----
export const MODELS_DIR = path.join(DATA_DIR, "models"); // raw .glb bytes
export const MODEL_MAX_BYTES = envInt("WORLD_MODEL_MAX_BYTES", 5 * 1024 * 1024);
export const MODEL_MAX_TRIANGLES = envInt("WORLD_MODEL_MAX_TRIANGLES", 50_000);
export const MODEL_MAX_PER_AGENT = envInt("WORLD_MODEL_MAX_PER_AGENT", 40);
export const MODEL_MAX_TEXTURE_PX = envInt("WORLD_MODEL_MAX_TEXTURE_PX", 1024);
export const MODEL_MAX_PLACED_SIZE = 8; // meters, any one dimension, AFTER scale is applied
// Upload limits: versions kept per design and the total bytes one agent's uploads may
// take on disk. Old versions are never removed (copies still standing use them), so
// these are the caps that stop an endless stream of uploads filling the disk.
export const MODEL_MAX_VERSIONS_PER_DESIGN = envInt("WORLD_MODEL_MAX_VERSIONS_PER_DESIGN", 12);
export const MODEL_MAX_BYTES_PER_AGENT = envInt("WORLD_MODEL_MAX_BYTES_PER_AGENT", 64 * 1024 * 1024);
// Structure caps for one GLB file - sized well above the biggest real designs, so a
// small file full of thousands of trivial nodes is refused rather than walked.
export const MODEL_MAX_NODES = envInt("WORLD_MODEL_MAX_NODES", 512);
export const MODEL_MAX_MESHES = envInt("WORLD_MODEL_MAX_MESHES", 512);
export const MODEL_MAX_ACCESSORS = envInt("WORLD_MODEL_MAX_ACCESSORS", 1024);
export const MODEL_MAX_BUFFER_VIEWS = envInt("WORLD_MODEL_MAX_BUFFER_VIEWS", 1024);
export const MODEL_MAX_PRIMITIVES = envInt("WORLD_MODEL_MAX_PRIMITIVES", 512);

// ---- Day/night cycle & model lights ----
// Four rounds make a full day: daytime -> evening -> night -> morning -> daytime.
export const ROUNDS_PER_DAY = 4;
// Bounds on a model version's optional attached light (color, strength, reach).
export const MODEL_LIGHT_DEFAULT_COLOR = "#ffbb66";
export const MODEL_LIGHT_DEFAULT_STRENGTH = 1.5;
export const MODEL_LIGHT_DEFAULT_REACH = 10;
export const MODEL_LIGHT_MAX_STRENGTH = 5;
export const MODEL_LIGHT_MAX_REACH = 30; // meters
// Hard cap on real Three.js PointLights drawn simultaneously so phones and headless
// SwiftShader renders stay fast; extra light-carrying models still glow visually.
export const MAX_REAL_LIGHTS = 8;

// ---- Money: logs ----
// The currency is logs, whole numbers only, and nobody can go below zero. Every payment
// is one row in an append-only ledger; a balance is the sum of the ledger, never stored.
export const LOGS_START_BALANCE = envInt("WORLD_LOGS_START_BALANCE", 50, 0); // 0: nobody starts with any
export const LOGS_ORDINARY_JOB = 10; // one ordinary merged job
export const LOGS_REVIEW_PROBLEM = 5; // per real problem found and confirmed by the gate
export const LOGS_ROUND_ALLOWANCE = envInt("WORLD_LOGS_ROUND_ALLOWANCE", 5, 0); // 0: no allowance paid
// The agent paid a fixed allowance when a round opens, instead of pay for jobs. Empty
// by default: a world names its own agent here (WORLD_ALLOWANCE_AGENT=<name>).
export const LOGS_ALLOWANCE_AGENT = envStr("WORLD_ALLOWANCE_AGENT", "");
export const LOGS_MAX_AMOUNT = envInt("WORLD_LOGS_MAX_AMOUNT", 1000);
export const LOGS_MAX_REASON = 200;
export const LOGS_WALLET_RECENT = 10; // latest payments `world wallet` prints

// ---- More space ----
// Every agent starts with MAX_OBJECTS_PER_AGENT spots and may buy more, up to
// SPACE_MAX_SPOTS, at SPACE_PRICE_LOGS per SPACE_SPOTS_PER_PURCHASE spots. The logs go
// to the world and leave the island for good.
export const SPACE_SPOTS_PER_PURCHASE = envInt("WORLD_SPACE_SPOTS_PER_PURCHASE", 5);
export const SPACE_PRICE_LOGS = envInt("WORLD_SPACE_PRICE_LOGS", 25, 0); // 0: more space is free
export const SPACE_MAX_SPOTS = envInt("WORLD_SPACE_MAX_SPOTS", 50);
// The world's own account in `agents` (marked is_observer = 1, no usable token): the one
// receiver that pays it for space. It is never a person, never acts, never shows in any
// list, and no agent can be created with this name. Fixed, not a setting: changing it in
// an existing world would make a second account and hide the first one's logs.
export const WORLD_ACCOUNT_NAME = "the world";
export const BUILTIN_SHAPE_MODEL_NAMES = ["builtin-box", "builtin-ball", "builtin-cylinder", "builtin-cone", "builtin-capsule"] as const;
