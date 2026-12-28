import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

// Same scratch-db setup as the other test files (see auth.test.ts's comment on
// WORLD_DATA_DIR): an in-memory db and a throwaway data dir per test file.
process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-test-"));
const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const models = await import("../models.js");

await initPhysics();

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const WORLD_BIN = path.join(REPO_ROOT, "bin", "world.mjs");

// ---- Minimal GLB fixture, copied from models.test.ts: validateGlb only reads the
// accessor min/max/count from the JSON chunk, so no BIN chunk or vertex data is needed.
function packGlb(json: unknown): Buffer {
  const jsonBuf = Buffer.from(JSON.stringify(json), "utf8");
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  const jsonPadded = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);
  const jsonChunkHeader = Buffer.alloc(8);
  jsonChunkHeader.writeUInt32LE(jsonPadded.length, 0);
  jsonChunkHeader.writeUInt32LE(0x4e4f534a, 4);
  const chunks = [jsonChunkHeader, jsonPadded];
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  const total = header.length + chunks.reduce((n, c) => n + c.length, 0);
  header.writeUInt32LE(total, 8);
  return Buffer.concat([header, ...chunks]);
}

// 2m x 3m x 1m: tall enough that a second model stacked on top is well above eye level.
function validGlb() {
  return packGlb({
    asset: { version: "2.0" },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [2, 3, 1] }],
  });
}

test("look text: a stacked model reads as height off the ground and on top of what it rests on (even from above)", () => {
  const { agent } = createAgent({ name: "pitch-looker" });
  ws.openRound(20);
  ws.doTurn(agent, 0);
  // Pin the body at the middle of the meadow facing +z (test setup only) so the stack
  // goes exactly 2m ahead, in the middle of the look cone.
  db.prepare("UPDATE bodies SET x=0, y=1, z=0, yaw=0 WHERE agent_id=?").run(agent.id);

  models.addModel(agent, "gift-pile", validGlb());
  models.addModel(agent, "cocoa-table", validGlb());
  assert.ok(ws.doPlaceModel(agent, "gift-pile", 1, 0, 2));
  // Same spot, so it lands on top of the gift-pile (surfaceHeightAt stacks it).
  assert.ok(ws.doPlaceModel(agent, "cocoa-table", 0.5, 0, 2));

  const lines = ws.whatIsInView(agent).map(ws.describeSeen);
  const top = lines.find((l) => l.includes("cocoa-table"));
  assert.ok(top, `expected the stacked cocoa-table in view: ${JSON.stringify(lines)}`);
  assert.ok(top!.includes("3m off the ground"), `the stacked model is 3m off the ground: ${top}`);
  assert.ok(top!.includes(", on top of gift-pile"), `the stacked model rests on the gift-pile: ${top}`);
  const bottom = lines.find((l) => l.includes("gift-pile") && !l.includes("cocoa-table"));
  assert.ok(bottom, `expected the gift-pile itself in view: ${JSON.stringify(lines)}`);
  assert.ok(
    !bottom!.includes("off the ground") && !bottom!.includes("m up") && !bottom!.includes("m down"),
    `the gift-pile is on the ground so no height is stated: ${bottom}`,
  );
  assert.ok(!bottom!.includes("on top of"), `the gift-pile is on the ground: ${bottom}`);

  // Stand (test setup only) high above the stack: heights are measured from the ground, not the eyes.
  db.prepare("UPDATE bodies SET y=? WHERE agent_id=?").run(6, agent.id);
  const fromAboveLines = ws.whatIsInView(agent).map(ws.describeSeen);
  const fromAbove = fromAboveLines.find((l) => l.includes("cocoa-table"))!;
  assert.ok(fromAbove.includes("3m off the ground"), `from above the stack still reads off the ground: ${fromAbove}`);
  assert.ok(!fromAbove.includes("m down"), `must not say down from above: ${fromAbove}`);
  assert.ok(fromAbove.includes(", on top of gift-pile"), fromAbove);
  const bottomFromAbove = fromAboveLines.find((l) => l.includes("gift-pile") && !l.includes("cocoa-table"))!;
  assert.ok(!bottomFromAbove.includes("m down") && !bottomFromAbove.includes("off the ground"), bottomFromAbove);
});

test("the saved-picture cache only answers for the exact pitch it was drawn at", () => {
  const { agent } = createAgent({ name: "pitch-cache" });
  ws.openRound(10);
  ws.setLastLookImage(agent.id, "/tmp/level.png");
  assert.equal(ws.getLastLookImage(agent.id), "/tmp/level.png", "a level look cache answers a plain picture");
  assert.equal(ws.getLastLookImage(agent.id, 30), null, "a level cache must not answer an up-tilted picture");
  assert.equal(ws.getLastLookImage(agent.id, -30), null, "a level cache must not answer a down-tilted picture");

  ws.setLastLookImage(agent.id, "/tmp/up30.png", 30);
  assert.equal(ws.getLastLookImage(agent.id, 30), "/tmp/up30.png", "a tilted cache answers that same angle");
  assert.equal(ws.getLastLookImage(agent.id), null, "a tilted cache must not answer a plain picture");
  assert.equal(ws.getLastLookImage(agent.id, -30), null);

  // Any body-mutating action still clears the cache, whatever angle it held.
  ws.doTurn(agent, 15);
  assert.equal(ws.getLastLookImage(agent.id), null);
  assert.equal(ws.getLastLookImage(agent.id, 30), null);
});

function runWorld(args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }>((resolve, reject) => {
    const child = spawn(process.execPath, [WORLD_BIN, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }));
    child.stdin.end();
  });
}

test("bin/world.mjs picture passes --up/--down as query args and refuses giving both", async () => {
  // a small valid PNG made here, so the test needs no picture files on disk
  const expected = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
    "base64",
  );
  const seenUrls: string[] = [];
  const srv = http.createServer((req, res) => {
    seenUrls.push(req.url ?? "");
    res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(expected.length) });
    res.end(expected);
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const { port } = srv.address() as { port: number };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-pitch-cli-"));
  try {
    const env = { ...process.env, WORLD_URL: `http://127.0.0.1:${port}`, WORLD_TOKEN: "dummy-pitch-test-token" };
    const up = await runWorld(["picture", "--up", "30", "--save", path.join(tmpDir, "up.png")], env);
    assert.equal(up.code, 0, up.stderr.toString());
    const down = await runWorld(["picture", "--down", "12.5", "--save", path.join(tmpDir, "down.png")], env);
    assert.equal(down.code, 0, down.stderr.toString());
    const plain = await runWorld(["picture", "--save", path.join(tmpDir, "plain.png")], env);
    assert.equal(plain.code, 0, plain.stderr.toString());
    assert.deepEqual(seenUrls, ["/api/picture?up=30", "/api/picture?down=12.5", "/api/picture"]);

    const both = await runWorld(["picture", "--up", "10", "--down", "10"], env);
    assert.equal(both.code, 2);
    assert.match(both.stderr.toString(), /not both/);
    assert.equal(seenUrls.length, 3, "refused before making any request");
  } finally {
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("HTTP /api/picture --up/--down tilt one picture: different views, angle-aware cache, limits", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-pitch-http-"));
  const adminToken = "test-picture-pitch-admin-token";
  const net = await import("node:net");
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

  const srv = spawn(process.execPath, [path.join(REPO_ROOT, "dist", "server.js")], {
    cwd: REPO_ROOT,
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
        body: JSON.stringify({ name: "pitcher", color: "#44aa66" }),
      })
    ).json()) as { ok: boolean; token: string; agent: { id: number } };
    assert.equal(created.ok, true);
    const token = created.token;
    const agentId = created.agent.id;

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
      return r.json() as Promise<{ ok: boolean; message?: string; wordList?: string[] }>;
    };
    const pic = async (qs = "") => {
      const r = await fetch(`${base}/api/picture${qs}`, { headers: { Authorization: `Bearer ${token}` } });
      const buf = Buffer.from(await r.arrayBuffer());
      let err: string | null = null;
      if (r.status !== 200) {
        try {
          err = (JSON.parse(buf.toString("utf8")) as { error?: string }).error ?? null;
        } catch {}
      }
      return { status: r.status, body: buf, error: err };
    };
    const bodyNow = async () => {
      const scene = (await (await fetch(`${base}/api/scene`)).json()) as {
        bodies: Array<{ agentId: number | null; x: number; y: number; z: number; yaw: number }>;
      };
      return scene.bodies.find((b) => b.agentId === agentId)!;
    };

    // A look renders and caches the straight-ahead picture.
    assert.equal((await act("look")).ok, true);
    const level = (await pic("")).body;
    assert.ok(level.length > 10_000, "expected a real rendered PNG");
    assert.ok((await pic("")).body.equals(level), "same angle, nothing moved: reuses the cached level render");

    // Up and down are each their own view, different from level and from each other.
    const up = await pic("?up=30");
    const down = await pic("?down=30");
    assert.equal(up.status, 200);
    assert.equal(down.status, 200);
    assert.ok(up.body.length > 10_000 && down.body.length > 10_000);
    assert.ok(!up.body.equals(level), "looking up 30 deg should not give the level view");
    assert.ok(!down.body.equals(level), "looking down 30 deg should not give the level view");
    assert.ok(!up.body.equals(down.body), "up and down should be different views");

    // Cache, both ways round: a same-angle repeat reuses its own render; a plain picture
    // after a tilted one is straight ahead again, never the tilted cache.
    assert.ok((await pic("?up=30")).body.equals(up.body), "repeating the same tilted angle reuses its cache");
    const levelAgain = (await pic("")).body;
    assert.ok(!levelAgain.equals(up.body), "a plain picture after an up picture must not hand out the tilted render");
    assert.ok(!levelAgain.equals(down.body), "a plain picture after a down picture must not hand out the tilted render");
    assert.ok(levelAgain.equals(level), "the next plain picture looks straight ahead again");
    assert.ok((await pic("?down=30")).body.equals(down.body));

    // Tilting is for that one picture only: the body's spot and heading are untouched,
    // and the next move still walks the way it faces.
    const before = await bodyNow();
    await pic("?up=60");
    await pic("?down=60");
    const after = await bodyNow();
    assert.equal(after.x, before.x);
    assert.equal(after.z, before.z);
    assert.equal(after.yaw, before.yaw, "tilting a picture must not change which way the agent faces");
    assert.equal((await act("move", { direction: "forward", distance: 2 })).ok, true);
    const moved = await bodyNow();
    const dx = moved.x - after.x;
    const dz = moved.z - after.z;
    assert.ok(Math.hypot(dx, dz) > 0.5, "expected the move to actually move");
    let turned = Math.atan2(dx, dz) - after.yaw;
    while (turned > Math.PI) turned -= 2 * Math.PI;
    while (turned < -Math.PI) turned += 2 * Math.PI;
    assert.ok(Math.abs(turned) < 0.15, `forward move should go the way the agent was facing (off by ${turned})`);

    // Limits: at most 80 degrees either way, a positive number, one direction at a time.
    for (const [qs, re] of [
      ["?up=81", /80/],
      ["?down=81", /80/],
      ["?up=-5", /positive/i],
      ["?up=abc", /number/i],
      ["?up=10&down=10", /not both/i],
    ] as Array<[string, RegExp]>) {
      const res = await pic(qs);
      assert.equal(res.status, 400, `${qs} should be refused with 400`);
      assert.match(res.error ?? "", re, `${qs} error should say why: ${res.error}`);
    }
    // The 80-degree boundary itself is allowed both ways.
    assert.equal((await pic("?up=80")).status, 200);
    assert.equal((await pic("?down=80")).status, 200);
  } finally {
    srv.kill("SIGTERM");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
