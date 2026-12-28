import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Each test file gets its own scratch database AND its own scratch data directory: set
// both before the first (dynamic) import of anything that touches db.ts/config.ts,
// since static imports are hoisted and would open the real data/world.db (or write
// real files under data/) before these lines ever ran. WORLD_DB_PATH alone only
// redirects the SQLite rows - renders and uploaded models are written to disk
// under DATA_DIR regardless, so without WORLD_DATA_DIR too, a test run writes real
// files into the real data/ directory (caught when a models.test.ts run overwrote a
// real uploaded model's file because a fresh in-memory db restarts its own IDs from 1).
process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-test-"));
const { hashToken, generateToken, resolveAgentByToken, createAgent } = await import("../auth.js");

test("hashToken is deterministic and different inputs hash differently", () => {
  assert.equal(hashToken("abc"), hashToken("abc"));
  assert.notEqual(hashToken("abc"), hashToken("abd"));
});

test("generateToken produces distinct, reasonably long tokens", () => {
  const a = generateToken();
  const b = generateToken();
  assert.notEqual(a, b);
  assert.ok(a.length >= 24);
});

test("createAgent's token resolves back to that exact agent, nothing else", () => {
  const { agent, token } = createAgent({ name: "alice" });
  const resolved = resolveAgentByToken(token);
  assert.ok(resolved);
  assert.equal(resolved!.id, agent.id);
  assert.equal(resolved!.name, "alice");
});

test("an unknown token resolves to null - gets nowhere, not someone else's identity", () => {
  createAgent({ name: "bob" });
  assert.equal(resolveAgentByToken("not-a-real-token"), null);
  assert.equal(resolveAgentByToken(undefined), null);
  assert.equal(resolveAgentByToken(""), null);
});

test("no command path takes an agent name as the caller - only resolveAgentByToken resolves identity, and it ignores any name argument because it has none", () => {
  const { agent: alice, token: aliceToken } = createAgent({ name: "carol" });
  // The only call shape resolveAgentByToken accepts is the token itself - there is no
  // overload or parameter that could carry a claimed name instead.
  assert.equal(resolveAgentByToken.length, 1);
  assert.equal(resolveAgentByToken(aliceToken)!.id, alice.id);
});
