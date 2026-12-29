import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-pic-fresh-"));
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");

await initPhysics();

test("last_look_image_path is cleared on any body-mutating action and preserved across pure chat", () => {
  const { agent: alice } = createAgent({ name: "pic-alice", color: "#4477cc" });
  const { agent: bob } = createAgent({ name: "pic-bob", color: "#cc8844" });
  ws.openRound(20);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);

  ws.setLastLookImage(alice.id, "/tmp/fake-alice-1.png");
  ws.setLastLookImage(bob.id, "/tmp/fake-bob-1.png");

  // Pure chat does not alter any body, so cached look renders remain valid.
  ws.doChat(alice, "pic-alice", "hi bob");
  assert.equal(ws.getLastLookImage(alice.id), "/tmp/fake-alice-1.png");
  assert.equal(ws.getLastLookImage(bob.id), "/tmp/fake-bob-1.png");

  // Turning invalidates cached look renders so `world picture` re-renders the new heading.
  ws.doTurn(alice, 90);
  assert.equal(ws.getLastLookImage(alice.id), null);
  assert.equal(ws.getLastLookImage(bob.id), null);

  // Moving invalidates cached look renders too.
  ws.setLastLookImage(alice.id, "/tmp/fake-alice-2.png");
  ws.setLastLookImage(bob.id, "/tmp/fake-bob-2.png");
  ws.doMove(alice, "forward", 2);
  assert.equal(ws.getLastLookImage(alice.id), null);
  assert.equal(ws.getLastLookImage(bob.id), null);

  // Another agent placing an object invalidates everyone's cached look renders.
  ws.setLastLookImage(alice.id, "/tmp/fake-alice-3.png");
  ws.doPlace(bob, "box", { x: 1, y: 1, z: 1 }, "#ff2222", 2);
  assert.equal(ws.getLastLookImage(alice.id), null);

  // Respawn invalidates cached look renders.
  ws.setLastLookImage(alice.id, "/tmp/fake-alice-4.png");
  ws.doRespawn(alice);
  assert.equal(ws.getLastLookImage(alice.id), null);
});

test("HTTP /api/picture re-serves cached render when nothing moved, and re-renders fresh PNG immediately after turn or move without requiring an extra look", async () => {
  const repoRoot = path.resolve(import.meta.dirname, "..", "..");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-pic-http-"));
  const adminToken = "test-picture-freshness-admin-token";
  // Pick a free ephemeral loopback port so we never touch the live world port.
  const net = await import("node:net");
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

  const srv = spawn(process.execPath, [path.join(repoRoot, "dist", "server.js")], {
    cwd: repoRoot,
    env: {
      ...process.env,
      WORLD_HOST: "127.0.0.1",
      WORLD_PORT: String(port),
      WORLD_CHROME_NO_SANDBOX: "1",
      WORLD_ADMIN_TOKEN: adminToken,
      WORLD_DATA_DIR: tmpDir,
      WORLD_DB_PATH: path.join(tmpDir, "world.db"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`${base}/api/scene`);
        if (r.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }

    const created = (await (
      await fetch(`${base}/api/admin/create-agent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ name: "looker", color: "#4477cc" }),
      })
    ).json()) as { ok: boolean; token: string };
    assert.equal(created.ok, true);
    const token = created.token;

    await fetch(`${base}/api/admin/open-round`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ actionsPerAgent: 20 }),
    });

    const act = async (verb: string, args: Record<string, unknown> = {}) => {
      const r = await fetch(`${base}/api/act`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ verb, args }),
      });
      return r.json() as Promise<{ ok: boolean; wordList?: string[] }>;
    };
    const pic = async () => {
      const r = await fetch(`${base}/api/picture`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(r.status, 200);
      return Buffer.from(await r.arrayBuffer());
    };

    // Place a vivid red box right ahead so turning 180 deg produces an unmistakable change.
    assert.equal((await act("place", { shapeKind: "box", sizeX: 2, sizeY: 2, sizeZ: 2, color: "#ff2222", distanceAhead: 4 })).ok, true);
    const look1 = await act("look");
    assert.ok(look1.wordList?.some((w) => w.includes("#ff2222")));

    const pic1 = await pic();
    const pic1Repeat = await pic();
    assert.ok(pic1.length > 10_000, "expected real rendered PNG");
    assert.ok(pic1.equals(pic1Repeat), "repeated picture with no world change should reuse cached render");

    // Turn 180 deg and request picture STRAIGHT AWAY (no intervening look): must NOT return stale pic1!
    assert.equal((await act("turn", { degrees: 180 })).ok, true);
    const picAfterTurn = await pic();
    assert.ok(picAfterTurn.length > 10_000);
    assert.ok(!picAfterTurn.equals(pic1), "picture straight after turn must render post-turn frame, not stale pre-turn cache");

    // Move forward 5m and request picture STRAIGHT AWAY: must NOT return stale picAfterTurn!
    assert.equal((await act("move", { direction: "forward", distance: 5 })).ok, true);
    const picAfterMove = await pic();
    assert.ok(picAfterMove.length > 10_000);
    assert.ok(!picAfterMove.equals(picAfterTurn), "picture straight after move must render post-move frame, not stale pre-move cache");
  } finally {
    srv.kill("SIGTERM");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
