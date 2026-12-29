import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

// Old recordings without the motion_json column must still open, read-only.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-old-db-"));
const dbPath = path.join(tmp, "world.db");
{
  const raw = new Database(dbPath);
  raw.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY, name TEXT, maker_agent_id INTEGER, created_at INTEGER);
            CREATE TABLE agents (id INTEGER PRIMARY KEY, name TEXT);
            CREATE TABLE model_versions (id INTEGER PRIMARY KEY, model_id INTEGER, version INTEGER, glb_path TEXT, triangle_count INTEGER, size_bytes INTEGER, natural_size_x REAL, natural_size_y REAL, natural_size_z REAL, created_at INTEGER, light_color TEXT, light_strength REAL, light_reach REAL);`);
  raw.prepare("INSERT INTO agents (id, name) VALUES (1, 'old-maker')").run();
  raw.prepare("INSERT INTO models (id, name, maker_agent_id, created_at) VALUES (1, 'old-windmill', 1, 1)").run();
  raw.prepare("INSERT INTO model_versions (id, model_id, version, glb_path, triangle_count, size_bytes, natural_size_x, natural_size_y, natural_size_z, created_at) VALUES (1, 1, 1, '1-v1.glb', 1, 10, 1, 1, 1, 1)").run();
  raw.close();
}
process.env.WORLD_DB_PATH = dbPath;
process.env.WORLD_DATA_DIR = tmp;
process.env.WORLD_DB_READONLY = "1";
const models = await import("../models.js");

test("old recording without motion_json still opens read-only", () => {
  const info = models.getModelInfoByVersionId(1);
  assert.ok(info, "version resolves");
  assert.equal(info?.name, "old-windmill");
  assert.equal(info?.motion, null, "no motion column means no motion, not a crash");
});
