import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-look-errors-"));
const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");

await initPhysics();

function insertLog(agentId: number | null, verb: string, detail: unknown = {}): number {
  return Number(db.prepare("INSERT INTO action_log (agent_id, verb, detail, server_version, world_rules, at) VALUES (?, ?, ?, NULL, NULL, ?)").run(agentId, verb, JSON.stringify(detail), Date.now()).lastInsertRowid);
}

test("look --changes shows personal notices at the top and only then marks them seen", () => {
  const sender = createAgent({ name: "lookerr-sender" }).agent;
  const receiver = createAgent({ name: "lookerr-receiver" }).agent;
  ws.openRound(100);
  ws.ensureBodyRecorded(receiver);
  const giftId = insertLog(sender.id, "give", { toAgentId: receiver.id, toName: receiver.name, description: "box" });
  for (let i = 0; i < 5; i++) insertLog(sender.id, "turn", { degrees: i });
  const shown = ws.recordLook(receiver, { allChanges: true });
  assert.equal(shown.notices.length, 1, "--changes shows the notice, not just the general list");
  assert.match(shown.notices[0], /gave you/);
  assert.equal(shown.changesSinceYourLastAction[0], shown.notices[0], "the notice leads the full list");
  const after = ws.recordLook(receiver);
  assert.equal(after.notices.length, 0, "shown once, then acknowledged");
  assert.ok(giftId > 0);
});


test("look answers with words and a picture note when rendering fails", async () => {
  const { spawn } = await import("node:child_process");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-look-errors-live-"));
  const port = 8497;
  const base = `http://127.0.0.1:${port}`;
  const admin = "test-look-errors-admin";
  const server = spawn(process.execPath, [path.join(process.cwd(), "dist", "server.js")], {
    cwd: process.cwd(),
    env: { ...process.env, WORLD_DATA_DIR: tmp, WORLD_DB_PATH: path.join(tmp, "world.db"), WORLD_PORT: String(port), WORLD_HOST: "127.0.0.1", WORLD_ADMIN_TOKEN: admin, CHROME_PATH: "/nonexistent/google-chrome" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    let up = false;
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(`${base}/api/scene`); if (r.ok) { up = true; break; } } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(up, "throwaway server started");
    const created = await (await fetch(`${base}/api/admin/create-agent`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin}` }, body: JSON.stringify({ name: "lookerr-agent", color: "#55aaee" }) })).json();
    assert.ok(created.ok, JSON.stringify(created));
    await fetch(`${base}/api/admin/open-round`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin}` }, body: JSON.stringify({ actionsPerAgent: 10 }) });
    const look = () =>
      fetch(`${base}/api/act`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${created.token}` }, body: JSON.stringify({ verb: "look", args: {} }) });
    // a new agent's first look carries its starting-logs notice at the top; look once to
    // show that, so the next answer starts with the words themselves
    await look();
    const r = await look();
    const body = (await r.json()) as { ok: boolean; message?: string; wordList?: string[] };
    assert.equal(r.status, 200, "look must answer even with the renderer off");
    assert.equal(body.ok, true);
    assert.ok(body.message?.startsWith("looked"), `words first: ${body.message}`);
    assert.match(body.message ?? "", /picture not ready/, "one clear line about the picture");
    assert.ok(Array.isArray(body.wordList), "word list present");
  } finally {
    server.kill("SIGTERM");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("late picture is kept when nobody has acted and thrown away after a turn", { timeout: 120000 }, async () => {
  const chrome = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
  if (!fs.existsSync(chrome)) throw new Error(`this test needs a real Chrome at ${chrome} - it must run and pass, not skip`);
  const { spawn } = await import("node:child_process");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-late-picture-"));
  const port = 8511;
  const base = `http://127.0.0.1:${port}`;
  const admin = "test-late-picture-admin";
  const server = spawn(process.execPath, [path.join(process.cwd(), "dist", "server.js")], {
    cwd: process.cwd(),
    env: { ...process.env, WORLD_DATA_DIR: tmp, WORLD_DB_PATH: path.join(tmp, "world.db"), WORLD_PORT: String(port), WORLD_HOST: "127.0.0.1", WORLD_ADMIN_TOKEN: admin, CHROME_PATH: chrome, WORLD_CHROME_NO_SANDBOX: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const act = async (token: string, verb: string, args: Record<string, unknown> = {}) => {
    const r = await fetch(`${base}/api/act`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ verb, args }) });
    return { status: r.status, body: await r.json() as any };
  };
  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(`${base}/api/scene`); if (r.ok) { up = true; break; } } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(up, "throwaway server started");
    const created = await (await fetch(`${base}/api/admin/create-agent`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin}` }, body: JSON.stringify({ name: "late-picture-agent", color: "#55aaee" }) })).json();
    assert.ok(created.ok, JSON.stringify(created));
    await fetch(`${base}/api/admin/open-round`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin}` }, body: JSON.stringify({ actionsPerAgent: 10 }) });
    const token = created.token as string;
    // Case 1: nobody acts - the late picture is kept and served at once.
    const look1 = await act(token, "look");
    assert.equal(look1.status, 200);
    await new Promise((r) => setTimeout(r, 2000));
    const pic1 = await fetch(`${base}/api/picture`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(pic1.status, 200, "kept late picture is served");
    const bytes1 = Buffer.from(await pic1.arrayBuffer());
    assert.ok(bytes1.length > 10_000, "a real PNG");
    // Case 2: the agent turns before the late picture lands - it is thrown away.
    const look2 = await act(token, "look");
    assert.equal(look2.status, 200);
    await act(token, "turn", { degrees: 90 });
    await new Promise((r) => setTimeout(r, 2000));
    const pic2 = await fetch(`${base}/api/picture`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(pic2.status, 200, "picture after a turn still answers (fresh render)");
    const bytes2 = Buffer.from(await pic2.arrayBuffer());
    assert.ok(!bytes2.equals(bytes1), "after a turn the picture is a fresh view, not the stale late one");
  } finally {
    server.kill("SIGTERM");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
