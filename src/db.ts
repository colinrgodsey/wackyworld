import Database from "better-sqlite3";
import fs from "node:fs";
import { BUILTIN_SHAPE_MODEL_NAMES, DATA_DIR, DB_PATH, MAX_OBJECTS_PER_AGENT, WORLD_ACCOUNT_NAME } from "./config.js";

export const READONLY = process.env.WORLD_DB_READONLY === "1";
if (!READONLY) fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new Database(DB_PATH, { readonly: READONLY });
if (!READONLY) {
  db.pragma("journal_mode = WAL"); // a crash mid-write leaves the last commit, not a torn file
  db.pragma("foreign_keys = ON");
}

// Every action is one SQLite transaction: it either commits in full (body positions, the
// log row, round usage) or not at all. A crash or restart loses nothing. Physics itself
// is never persisted
// mid-step - only the settled result after a transaction completes - so there's no
// intermediate physics state to corrupt on a crash.
if (!READONLY) db.exec(`
CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  is_observer INTEGER NOT NULL DEFAULT 0, -- observer account: no body, free camera, watches only
  bust_model TEXT,                         -- path under web/models/, relative, or NULL for a stand-in
  color TEXT NOT NULL DEFAULT '#8888ff',
  last_look_image_path TEXT,               -- the render that 'world picture' re-serves without re-rendering
  last_picture_pitch REAL NOT NULL DEFAULT 0, -- the camera pitch (degrees, + up) that cached render was drawn at
  last_notice_log_id INTEGER NOT NULL DEFAULT 0, -- personal look notices already shown at the top
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bodies (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,                       -- 'agent' | 'box' | 'sphere'
  agent_id INTEGER REFERENCES agents(id),   -- non-null only when kind='agent': which agent this IS
  owner_agent_id INTEGER REFERENCES agents(id), -- the maker; NULL for world-placed (the island)
  x REAL NOT NULL, y REAL NOT NULL, z REAL NOT NULL,
  yaw REAL NOT NULL DEFAULT 0,              -- heading in radians; "very basic physics" tracks yaw only
  vx REAL NOT NULL DEFAULT 0, vy REAL NOT NULL DEFAULT 0, vz REAL NOT NULL DEFAULT 0,
  size_x REAL NOT NULL DEFAULT 1, size_y REAL NOT NULL DEFAULT 1, size_z REAL NOT NULL DEFAULT 1,
  color TEXT NOT NULL DEFAULT '#cccccc',
  sign_text TEXT,                            -- plain text for kind='sign', never markup
  alive INTEGER NOT NULL DEFAULT 1,
  last_moved_by_agent_id INTEGER REFERENCES agents(id),
  model_version_id INTEGER REFERENCES model_versions(id), -- set only for kind='model', or kind='agent' bodies using an uploaded body model
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Agents' own uploaded models. A model's name
-- belongs to its maker for life - re-uploading under the same name from the same maker
-- adds a version; a placed body keeps the version it was placed with (model_version_id
-- above is a specific version row, not just the model), so a later re-upload never
-- changes what's already standing in the world.
CREATE TABLE IF NOT EXISTS models (
  id INTEGER PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  maker_agent_id INTEGER NOT NULL REFERENCES agents(id),
  removed_at INTEGER,                -- removing a model is a soft delete, not a real one: replay
                                      -- needs every past place-model action to stay resolvable, so
                                      -- a removed model's rows and files are kept, just hidden from
                                      -- 'model list' and refused for new placements.
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS model_versions (
  id INTEGER PRIMARY KEY,
  model_id INTEGER NOT NULL REFERENCES models(id),
  version INTEGER NOT NULL,
  glb_path TEXT NOT NULL,            -- relative path under data/models/, gitignored like renders
  triangle_count INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  natural_size_x REAL NOT NULL, natural_size_y REAL NOT NULL, natural_size_z REAL NOT NULL, -- unscaled bounding box, meters
  created_at INTEGER NOT NULL,
  UNIQUE (model_id, version)
);

-- action_log.id IS the step number - every
-- action already gets one of these rows, so reusing it (rather than a parallel step
-- counter) makes "every action gets a step number" true for free, including the
-- system-generated fall-respawn/fell-off-edge rows settleAndPersist() already writes.
-- server_version/world_rules are recorded per row since agents will change the code.
CREATE TABLE IF NOT EXISTS action_log (
  id INTEGER PRIMARY KEY,
  agent_id INTEGER REFERENCES agents(id),
  verb TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',        -- JSON: args + outcome, for the timelapse later
  server_version TEXT,
  world_rules TEXT,                         -- JSON snapshot of the relevant config.ts constants
  at INTEGER NOT NULL
);

-- What changed in a given step (action_log.id), with enough to undo or redo it. 'body'
-- rows cover added/removed/moved/recolored/resized/model-changed bodies alike (a single
-- before/after row diff covers all of those uniformly); 'chat' rows cover a new message.
-- before is NULL only for a brand new body (never for 'removed' - that's alive 1->0 on
-- an existing row, which has a real before). Rows are never updated or deleted once
-- written: steps are never changed or deleted.
CREATE TABLE IF NOT EXISTS replay_changes (
  id INTEGER PRIMARY KEY,
  step INTEGER NOT NULL REFERENCES action_log(id),
  kind TEXT NOT NULL,            -- 'body' | 'chat'
  entity_id INTEGER NOT NULL,    -- bodies.id or chat_log.id
  before TEXT,                   -- JSON row snapshot, NULL only for a newly created body
  after TEXT NOT NULL             -- JSON row snapshot
);

-- A moving body's sampled path for one step.
-- Only present for a body that actually moved during that step's physics settle -
-- physics.ts's settle() already omits a body whose start and end position are equal,
-- and already drops points collinear with their neighbors before this is ever written.
CREATE TABLE IF NOT EXISTS replay_paths (
  id INTEGER PRIMARY KEY,
  step INTEGER NOT NULL REFERENCES action_log(id),
  body_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,           -- ordinal within this body's path for this step
  t_ms INTEGER NOT NULL,          -- milliseconds since this step's settle() call started
  x REAL NOT NULL, y REAL NOT NULL, z REAL NOT NULL
);

-- A full dump of every body (alive and dead) as of this step, every 200 steps, so
-- jumping to an arbitrary point doesn't mean replaying thousands of deltas from step 1.
CREATE TABLE IF NOT EXISTS replay_snapshots (
  step INTEGER PRIMARY KEY REFERENCES action_log(id),
  at INTEGER NOT NULL,
  bodies_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_log (
  id INTEGER PRIMARY KEY,
  agent_id INTEGER REFERENCES agents(id),   -- NULL only if ever needed for a pure system message
  speaker_label TEXT NOT NULL,
  message TEXT NOT NULL,
  -- channel and reply_to exist from this table's first version, ahead of chat needing
  -- them: a column added before any real row exists needs no migration. 'world' is the
  -- only channel this project itself uses; anything else is reserved.
  channel TEXT NOT NULL DEFAULT 'world',
  reply_to INTEGER REFERENCES chat_log(id),
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rounds (
  id INTEGER PRIMARY KEY,
  opened_at INTEGER NOT NULL,
  actions_per_agent INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS round_usage (
  round_id INTEGER NOT NULL REFERENCES rounds(id),
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  actions_used INTEGER NOT NULL DEFAULT 0,
  last_seen_log_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (round_id, agent_id)
);

CREATE TABLE IF NOT EXISTS world_migrations (
  name TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);


-- one licence is one copy of a design. A row is either
-- in someone's inventory (body_id NULL) or placed in the world as the body it is bound to
-- (body_id set). body_id is UNIQUE so one body can never hold two licences, and every
-- alive uploaded-model body must have exactly one (built-in shapes are licence-free) (db.ts's backfillLicences + every verb that
-- creates, removes, gifts or swaps a copy keeps the pair in step, in one transaction).
CREATE TABLE IF NOT EXISTS licences (
  id INTEGER PRIMARY KEY,
  model_id INTEGER NOT NULL REFERENCES models(id),
  holder_agent_id INTEGER NOT NULL REFERENCES agents(id),
  body_id INTEGER UNIQUE REFERENCES bodies(id),   -- NULL = a licence in inventory
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- a swap offer - things (bodies) and/or inventory
-- licences on either side, coded as JSON arrays of { kind: 'body'|'licence', id }. Nothing
-- moves until the receiver accepts (swap accept), in one transaction; offers can be
-- withdrawn by the offerer, declined by the receiver, or lapse after two rounds.
CREATE TABLE IF NOT EXISTS swap_offers (
  id INTEGER PRIMARY KEY,
  from_agent_id INTEGER NOT NULL REFERENCES agents(id),
  to_agent_id INTEGER NOT NULL REFERENCES agents(id),
  give_json TEXT NOT NULL,
  want_json TEXT NOT NULL,
  round_id INTEGER,
  status TEXT NOT NULL DEFAULT 'open',   -- open | accepted | withdrawn | declined (lapsed is derived from round_id)
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

-- the one append-only ledger of every payment. Balances
-- are never stored - they are the sum of this table (in by to_agent_id, out by
-- from_agent_id). from_agent_id NULL means the logs came in from outside the world
-- (start, prize, job, review, allowance) and must carry a unique ref so the same job
-- can never be paid twice; internal transfers (pay, buy, swap) have from_agent_id set
-- and ref NULL. No verb anywhere updates or deletes a row here.
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  from_agent_id INTEGER REFERENCES agents(id),   -- NULL = paid in from outside the world
  to_agent_id INTEGER NOT NULL REFERENCES agents(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  kind TEXT NOT NULL,                            -- start|prize|job|review|allowance|pay|buy|swap
  reason TEXT NOT NULL DEFAULT '',
  ref TEXT,                                      -- unique for outside payments, NULL inside
  round_id INTEGER,
  at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bodies_alive ON bodies(alive);
CREATE INDEX IF NOT EXISTS idx_licences_holder ON licences(holder_agent_id);
CREATE INDEX IF NOT EXISTS idx_licences_model ON licences(model_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_ref ON payments(ref) WHERE ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_to ON payments(to_agent_id);
CREATE INDEX IF NOT EXISTS idx_payments_from ON payments(from_agent_id);
CREATE INDEX IF NOT EXISTS idx_swap_offers_to ON swap_offers(to_agent_id);
CREATE INDEX IF NOT EXISTS idx_action_log_at ON action_log(at);
CREATE INDEX IF NOT EXISTS idx_chat_log_at ON chat_log(at);
CREATE INDEX IF NOT EXISTS idx_replay_changes_step ON replay_changes(step);
CREATE INDEX IF NOT EXISTS idx_replay_paths_step ON replay_paths(step);
`);

// CREATE TABLE IF NOT EXISTS never adds a column to a table that already exists (the
// live dev database predates last_look_image_path and model_version_id) - this is the
// one place a column gets added to a table that might already be on disk without it.
function ensureColumn(table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}
if (!READONLY) {
  ensureColumn("agents", "last_look_image_path", "last_look_image_path TEXT");
  ensureColumn("agents", "last_picture_pitch", "last_picture_pitch REAL NOT NULL DEFAULT 0");
  ensureColumn("bodies", "model_version_id", "model_version_id INTEGER REFERENCES model_versions(id)");
  ensureColumn("bodies", "sign_text", "sign_text TEXT");
// owner_agent_id stays the original placer for the look labels; world give sets
// current_owner_agent_id to the new owner (NULL = still with the placer).
  ensureColumn("bodies", "current_owner_agent_id", "current_owner_agent_id INTEGER REFERENCES agents(id)");
  ensureColumn("models", "removed_at", "removed_at INTEGER");
  ensureColumn("model_versions", "light_color", "light_color TEXT");
  // the motion declarations for a version,
  // kept beside the version it belongs to (JSON array of {where, motion}). The
  // viewer reads it; the old GLB file is never touched.
  ensureColumn("model_versions", "motion_json", "motion_json TEXT");
  ensureColumn("model_versions", "light_strength", "light_strength REAL");
  ensureColumn("model_versions", "light_reach", "light_reach REAL");
  ensureColumn("action_log", "server_version", "server_version TEXT");
  ensureColumn("action_log", "world_rules", "world_rules TEXT");
  ensureColumn("action_log", "world_time", "world_time REAL");
  ensureColumn("rounds", "world_time", "world_time REAL");
  ensureColumn("agents", "last_notice_log_id", "last_notice_log_id INTEGER NOT NULL DEFAULT 0");
  ensureColumn("replay_snapshots", "licences_json", "licences_json TEXT");
  ensureColumn("replay_snapshots", "payments_json", "payments_json TEXT");
  // money: a price is a plain whole number of logs,
  // NULL when nothing is for sale.
  ensureColumn("models", "licence_price", "licence_price INTEGER");
  ensureColumn("bodies", "price", "price INTEGER");
  // how many things an agent may own - 25 to begin
  // with, and more bought with logs. Every spot count reads the agent's own number.
  ensureColumn("agents", "spots", `spots INTEGER NOT NULL DEFAULT ${MAX_OBJECTS_PER_AGENT}`);
}

//  "starting stock": everything already standing keeps
// standing, and its current owner holds the licence for that copy. Idempotent - runs at
// open on every start/restart, and only inserts the licences that are not there yet. The
// live database's copy ends up with exactly one licence, and the right owner, for every
// alive model body: this is the one-time migration that gets it there.
export function backfillLicences(): number {
  if (READONLY) return 0;
  const t = Date.now();
  const builtinNamePlaceholders = BUILTIN_SHAPE_MODEL_NAMES.map(() => "?").join(",");
  const info = db
    .prepare(
      `INSERT INTO licences (model_id, holder_agent_id, body_id, created_at, updated_at)
       SELECT mv.model_id, COALESCE(b.current_owner_agent_id, b.owner_agent_id), b.id, ?, ?
       FROM bodies b
       JOIN model_versions mv ON mv.id = b.model_version_id
       JOIN models m ON m.id = mv.model_id
       WHERE b.alive = 1 AND b.kind = 'model'
         AND NOT (m.maker_agent_id = (SELECT id FROM agents WHERE name = ?) AND m.name IN (${builtinNamePlaceholders}))
         AND COALESCE(b.current_owner_agent_id, b.owner_agent_id) IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM licences l WHERE l.body_id = b.id)`,
    )
    .run(t, t, WORLD_ACCOUNT_NAME, ...BUILTIN_SHAPE_MODEL_NAMES);
  return Number(info.changes);
}
backfillLicences();

// The database itself protects the ledger too, not just the verbs. Rows are never
// changed or deleted,
// a payment can never take the payer below zero, and nobody can pay themselves - so even
// a direct SQL mistake, or a future bug, cannot rewrite history or mint a balance. Kept
// in one place so a test that needs to clear the table (drop triggers, delete, put them
// back) uses exactly the same DDL the database runs with.
const LEDGER_TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS payments_no_update
BEFORE UPDATE ON payments
BEGIN
  SELECT RAISE(ABORT, 'the payments ledger is append-only - a payment row is never changed');
END;

CREATE TRIGGER IF NOT EXISTS payments_no_delete
BEFORE DELETE ON payments
BEGIN
  SELECT RAISE(ABORT, 'the payments ledger is append-only - a payment row is never deleted');
END;

CREATE TRIGGER IF NOT EXISTS payments_no_self_pay
BEFORE INSERT ON payments
WHEN NEW.from_agent_id IS NOT NULL AND NEW.from_agent_id = NEW.to_agent_id
BEGIN
  SELECT RAISE(ABORT, 'nobody can pay themselves');
END;

CREATE TRIGGER IF NOT EXISTS payments_no_overdraft
BEFORE INSERT ON payments
WHEN NEW.from_agent_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a payment cannot take a balance below zero')
  WHERE NEW.amount > (
    (SELECT COALESCE(SUM(CASE WHEN to_agent_id = NEW.from_agent_id THEN amount ELSE 0 END), 0)
          - COALESCE(SUM(CASE WHEN from_agent_id = NEW.from_agent_id THEN amount ELSE 0 END), 0)
     FROM payments
     WHERE to_agent_id = NEW.from_agent_id OR from_agent_id = NEW.from_agent_id)
  );
END;

CREATE TRIGGER IF NOT EXISTS payments_observer_never_pays
BEFORE INSERT ON payments
WHEN NEW.from_agent_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM agents WHERE id = NEW.from_agent_id AND is_observer = 1)
BEGIN
  SELECT RAISE(ABORT, 'the world account and observers never pay out');
END;
`;

/** Makes sure the ledger triggers exist (runs at every open, and after a test reset that
 * had to drop them to clear the table). */
export function ensureLedgerTriggers(): void {
  if (READONLY) return;
  db.exec(LEDGER_TRIGGERS_SQL);
}
ensureLedgerTriggers();

// the world's own ledger account. One reserved row in
// `agents`, marked is_observer = 1 (so it is out of every agent list already) with a token
// hash that no token can ever produce, so nobody can ever act as it. Paying the world for
// more space is an ordinary payment to this account. Added if missing at open, like the
// other additions - nothing else in the database changes.
export const WORLD_ACCOUNT_TOKEN_HASH = "!world-account-no-token!";
export function ensureWorldAccount(): number {
  const existing = db.prepare("SELECT id FROM agents WHERE name = ?").get(WORLD_ACCOUNT_NAME) as { id: number } | undefined;
  if (existing) return existing.id;
  if (READONLY) return 0;
  const info = db
    .prepare(
      `INSERT INTO agents (name, token_hash, is_observer, bust_model, color, created_at)
       VALUES (?, ?, 1, NULL, '#666666', ?)`,
    )
    .run(WORLD_ACCOUNT_NAME, WORLD_ACCOUNT_TOKEN_HASH, Date.now());
  return Number(info.lastInsertRowid);
}
ensureWorldAccount();

/** The world account's id (for payments to the world). */
export function worldAccountId(): number {
  const row = db.prepare("SELECT id FROM agents WHERE name = ?").get(WORLD_ACCOUNT_NAME) as { id: number } | undefined;
  if (!row) throw new Error(`the world account is missing - ${WORLD_ACCOUNT_NAME} should exist after open`);
  return row.id;
}

export interface AgentRow {
  id: number;
  name: string;
  token_hash: string;
  is_observer: number;
  bust_model: string | null;
  color: string;
  last_look_image_path: string | null;
  last_picture_pitch: number;
  created_at: number;
}

export interface BodyRow {
  id: number;
  kind: string;
  agent_id: number | null;
  owner_agent_id: number | null;
  price: number | null;
  /** Set by `world give`: the current owner. NULL = still with the original placer. */
  current_owner_agent_id: number | null;
  x: number;
  y: number;
  z: number;
  yaw: number;
  vx: number;
  vy: number;
  vz: number;
  size_x: number;
  size_y: number;
  size_z: number;
  color: string;
  sign_text: string | null;
  alive: number;
  last_moved_by_agent_id: number | null;
  model_version_id: number | null;
  created_at: number;
  updated_at: number;
}

export interface LicenceRow {
  id: number;
  model_id: number;
  holder_agent_id: number;
  /** The alive body this licence stands as, or NULL while it sits in inventory. */
  body_id: number | null;
  created_at: number;
  updated_at: number;
}

export interface SwapOfferRow {
  id: number;
  from_agent_id: number;
  to_agent_id: number;
  give_json: string;
  want_json: string;
  round_id: number | null;
  status: string;
  created_at: number;
  resolved_at: number | null;
}

export interface ModelRow {
  id: number;
  name: string;
  maker_agent_id: number;
  removed_at: number | null;
  licence_price: number | null;
  created_at: number;
}

export interface PaymentRow {
  id: number;
  from_agent_id: number | null;
  to_agent_id: number;
  amount: number;
  kind: string;
  reason: string;
  ref: string | null;
  round_id: number | null;
  at: number;
}

export interface ModelVersionRow {
  id: number;
  model_id: number;
  version: number;
  glb_path: string;
  triangle_count: number;
  size_bytes: number;
  natural_size_x: number;
  natural_size_y: number;
  natural_size_z: number;
  light_color: string | null;
  light_strength: number | null;
  light_reach: number | null;
  created_at: number;
}
