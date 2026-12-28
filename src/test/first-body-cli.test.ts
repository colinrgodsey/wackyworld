import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(DIST_DIR, "..");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function minimalGlb(): Buffer {
  const glb = {
    asset: { version: "2.0" },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
  };
  const jsonBuf = Buffer.from(JSON.stringify(glb), "utf8");
  const pad = (4 - (jsonBuf.length % 4)) % 4;
  const jsonPadded = Buffer.concat([jsonBuf, Buffer.alloc(pad, 0x20)]);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.writeUInt32LE(jsonPadded.length, 0);
  chunkHeader.writeUInt32LE(0x4e4f534a, 4);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonPadded.length, 8);
  return Buffer.concat([header, chunkHeader, jsonPadded]);
}

test("a new agent can onboard through the CLI with a shape or an uploaded body", { timeout: 120000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-first-body-cli-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const adminToken = "test-first-body-admin";
  const server = spawn(process.execPath, [path.join(DIST_DIR, "server.js")], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      WORLD_DATA_DIR: tmp,
      WORLD_DB_PATH: path.join(tmp, "world.db"),
      WORLD_PORT: String(port),
      WORLD_HOST: "127.0.0.1",
      WORLD_ADMIN_TOKEN: adminToken,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      try {
        if ((await fetch(`${base}/api/scene`)).ok) {
          up = true;
          break;
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.ok(up, "throwaway server started");
    const created = await (await fetch(`${base}/api/admin/create-agent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ name: "first-cli-agent", color: "#55aaee" }),
    })).json() as any;
    assert.ok(created.ok, JSON.stringify(created));
    const tokenFile = path.join(tmp, ".token-first-cli");
    fs.writeFileSync(tokenFile, created.token as string);
    const opened = await (await fetch(`${base}/api/admin/open-round`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ actionsPerAgent: 30 }),
    })).json() as any;
    assert.ok(opened.ok, JSON.stringify(opened));
    const cli = (args: string[], input?: Buffer): string => execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin", "world.mjs"), ...args, "--token-file", tokenFile],
      { env: { ...process.env, WORLD_URL: base }, encoding: "utf8", input },
    );

    assert.match(cli(["body", "capsule", "--color", "#abcdef"]), /became a #abcdef capsule/);
    assert.match(cli(["place", "--shapeKind", "cylinder", "--sizeX", "2", "--sizeY", "3", "--sizeZ", "4", "--color", "#445566", "--distanceAhead", "2"]), /placed a #445566 cylinder/);
    assert.match(cli(["place", "--shapeKind", "cone", "--check"]), /free - no action used and nothing placed/);
    assert.match(cli(["model", "add", "own-body"], minimalGlb()), /uploaded own-body v1/);
    assert.match(cli(["body", "own-body"]), /became own-body/);

    const db = new Database(path.join(tmp, "world.db"), { readonly: true });
    try {
      const placed = db.prepare("SELECT * FROM bodies WHERE kind = 'model' ORDER BY id DESC LIMIT 1").get() as any;
      assert.equal(placed.color, "#445566");
      assert.deepEqual([placed.size_x, placed.size_y, placed.size_z], [4, 3, 4]);
      assert.equal(db.prepare("SELECT id FROM licences WHERE body_id = ?").get(placed.id), undefined);
      const agentBody = db.prepare("SELECT * FROM bodies WHERE kind = 'agent' ORDER BY id DESC LIMIT 1").get() as any;
      assert.ok(agentBody.model_version_id);
    } finally {
      db.close();
    }
  } finally {
    server.kill("SIGTERM");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
