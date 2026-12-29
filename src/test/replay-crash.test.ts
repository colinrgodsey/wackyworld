import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Killing the server in the middle of an action leaves no half-recorded step. A real
// SIGKILL (uncatchable, no cleanup handler
// runs - the closest thing to pulling power without literally doing it) sent to a CHILD
// process mid-transaction, not just reasoning about the guarantee: the child begins a
// transaction by hand (bypassing world-state.ts's own transaction wrapper, for direct
// control), writes a step's worth of rows, then kills itself before COMMIT ever runs.
test("a process killed mid-transaction leaves no half-recorded step behind - verified with a real SIGKILL, not just reasoning about the guarantee", () => {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-crash-test-"));
  const dbPath = path.join(scratchDir, "crash.db");

  const childScript = `
    const Database = require(${JSON.stringify(path.join(REPO_ROOT, "node_modules/better-sqlite3"))});
    const db = new Database(${JSON.stringify(dbPath)});
    db.pragma("journal_mode = WAL");
    db.exec(\`
      CREATE TABLE action_log (id INTEGER PRIMARY KEY, verb TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE replay_changes (id INTEGER PRIMARY KEY, step INTEGER NOT NULL, kind TEXT NOT NULL, entity_id INTEGER NOT NULL, after TEXT NOT NULL);
    \`);
    // One real, fully-committed step first, to prove the DB works and to give the
    // killed step something after it to not corrupt.
    db.exec("BEGIN");
    db.prepare("INSERT INTO action_log (id, verb, at) VALUES (1, 'place', 1000)").run();
    db.prepare("INSERT INTO replay_changes (step, kind, entity_id, after) VALUES (1, 'body', 1, '{\\"id\\":1}')").run();
    db.exec("COMMIT");

    // Now the "mid-action" step: begin, write PART of what a real step would write
    // (the action_log row AND one replay_changes row), then die before COMMIT.
    db.exec("BEGIN");
    db.prepare("INSERT INTO action_log (id, verb, at) VALUES (2, 'push', 2000)").run();
    db.prepare("INSERT INTO replay_changes (step, kind, entity_id, after) VALUES (2, 'body', 2, '{\\"id\\":2}')").run();
    process.kill(process.pid, "SIGKILL");
  `;

  const result = spawnSync(process.execPath, ["-e", childScript], { cwd: REPO_ROOT, timeout: 10000 });
  assert.equal(result.signal, "SIGKILL", "the child must actually have been killed, not exited cleanly");

  // Reopen fresh, as the real server would on restart - WAL recovery happens
  // transparently on open, with no special handling needed anywhere in this project.
  const reopened = new Database(dbPath);
  const steps = reopened.prepare("SELECT id, verb FROM action_log ORDER BY id").all();
  const changes = reopened.prepare("SELECT step, entity_id FROM replay_changes ORDER BY id").all();
  reopened.close();

  assert.deepEqual(steps, [{ id: 1, verb: "place" }], "only the fully-committed step survives - the killed one leaves no row at all");
  assert.deepEqual(changes, [{ step: 1, entity_id: 1 }], "only the fully-committed step's change survives");

  fs.rmSync(scratchDir, { recursive: true, force: true });
});
