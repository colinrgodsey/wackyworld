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
      const p = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(p));
    });
    srv.on("error", reject);
  });
}

test("world place --check and world locate through the CLI: free, honest, and nothing written", { timeout: 120000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-hm-cli-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const adminToken = "test-admin-hm-cli";
  const server = spawn(process.execPath, [path.join(DIST_DIR, "server.js")], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      WORLD_DATA_DIR: tmp,
      WORLD_DB_PATH: path.join(tmp, "world.db"),
      WORLD_PORT: String(port),
      WORLD_CHROME_NO_SANDBOX: "1",
      WORLD_HOST: "127.0.0.1",
      WORLD_ADMIN_TOKEN: adminToken,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const dbPath = path.join(tmp, "world.db");
    const DIR = "(north|north-east|east|south-east|south|south-west|west|north-west)";
  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      try {
        if ((await fetch(`${base}/api/scene`)).ok) {
          up = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(up, "throwaway server started");

    const adminPost = async (p: string, body: unknown) => {
      const r = await fetch(`${base}${p}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify(body),
      });
      return (await r.json()) as any;
    };
    const created = await adminPost("/api/admin/create-agent", { name: "hm-cli", color: "#55aaee" });
    assert.ok(created.ok, JSON.stringify(created));
    const tf = path.join(tmp, ".token-hm-cli");
    fs.writeFileSync(tf, created.token as string);
    const bob = await adminPost("/api/admin/create-agent", { name: "hm-cli-bob", color: "#ee9944" });
    assert.ok(bob.ok, JSON.stringify(bob));
    const btf = path.join(tmp, ".token-hm-cli-bob");
    fs.writeFileSync(btf, bob.token as string);
    assert.ok((await adminPost("/api/admin/open-round", { actionsPerAgent: 30 })).ok);

    const cli = (args: string[]): string =>
      execFileSync(process.execPath, [path.join(REPO_ROOT, "bin", "world.mjs"), ...args, "--token-file", tf], {
        env: { ...process.env, WORLD_URL: base },
        encoding: "utf8",
      });
    const cliFail = (args: string[]): { stderr: string } => {
      try {
        cli(args);
      } catch (e: any) {
        return { stderr: String(e.stderr ?? "") };
      }
      assert.fail(`expected the CLI to refuse: world ${args.join(" ")}`);
    };
    const readDb = () => {
      const d = new Database(dbPath, { readonly: true });
      try {
        return {
          log: (d.prepare("SELECT COALESCE(MAX(id), 0) as m FROM action_log").get() as any).m,
          bodies: (d.prepare("SELECT COUNT(*) as c FROM bodies").get() as any).c,
          used: (d.prepare("SELECT COALESCE(SUM(actions_used), 0) as n FROM round_usage").get() as any).n,
        };
      } finally {
        d.close();
      }
    };

    // --check: free, words only, nothing written
    const before = readDb();
    const check1 = cli(["place", "--shapeKind", "box", "--sizeX", "1", "--sizeY", "1", "--sizeZ", "1", "--color", "#4477cc", "--distanceAhead", "3", "--check"]);
    assert.match(check1, /check: a #4477cc box would rest on the ground, at \([\d.-]+, [\d.-]+\), 3\.0m ahead of you/);
    assert.match(check1, /free - no action used and nothing placed/);
    assert.deepEqual(readDb(), before, "--check wrote nothing and charged nothing");

    // a bad --check is refused as free as the real place would refuse it
    const badCheck = cliFail(["place", "--shapeKind", "box", "--sizeX", "1", "--color", "not-a-color", "--check"]);
    assert.match(badCheck.stderr, /color must be a hex code/);
    assert.deepEqual(readDb(), before, "a refused check costs nothing");

    // the real place, then a check on top of it, then the real place on top
    const placed1 = cli(["place", "--shapeKind", "box", "--sizeX", "1", "--sizeY", "1", "--sizeZ", "1", "--color", "#4477cc", "--distanceAhead", "3"]);
    assert.match(placed1, /placed a #4477cc box/);
    assert.ok(!placed1.includes("on top of"), placed1);
    assert.equal(readDb().used, before.used + 1, "the real place costs one action");

    const check2 = cli(["place", "--shapeKind", "box", "--sizeX", "1", "--sizeY", "1", "--sizeZ", "1", "--color", "#445566", "--distanceAhead", "3", "--check"]);
    const topLabel = /would rest on top of (a #4477cc box #\d+ \(yours\)), 1\.0m off the ground/.exec(check2);
    assert.ok(topLabel, check2);
    const placed2 = cli(["place", "--shapeKind", "box", "--sizeX", "1", "--sizeY", "1", "--sizeZ", "1", "--color", "#445566", "--distanceAhead", "3"]);
    assert.ok(placed2.includes(` - on top of ${topLabel![1]}`), placed2);

    // locate: the list, one by #id, one by look number, someone else's, and an unknown id
    const locateAll = cli(["locate"]);
    assert.match(locateAll, /^you own 2 of 25 things:/);
    assert.match(locateAll, new RegExp(`#\\d+ a #4477cc box, 3\\.0m ${DIR}`), locateAll);
    assert.match(locateAll, new RegExp(`#\\d+ a #445566 box, 3\\.0m ${DIR}`), locateAll);
    const firstId = /#(\d+) a #4477cc box/.exec(locateAll)![1];
    const one = cli(["locate", `#${firstId}`]);
    const DIRTURN = "(straight ahead|turn \\d+ degrees? (left|right))";
    assert.match(one.trim(), new RegExp(`^#${firstId} a #4477cc box, 3\\.0m ${DIR}, ${DIRTURN}$`));
    const byNumber = cli(["locate", "1"]);
    assert.match(byNumber.trim(), new RegExp(`^#\\d+ a #(?:4477cc|445566) box, 3\\.0m ${DIR}, ${DIRTURN}$`));

    // bob's box: only says whose it is
    const bobPlace = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin", "world.mjs"), "place", "--shapeKind", "box", "--color", "#ff0000", "--distanceAhead", "2", "--token-file", btf],
      { env: { ...process.env, WORLD_URL: base }, encoding: "utf8" },
    );
    assert.match(bobPlace, /placed a #ff0000 box/);
    const dbNow = new Database(dbPath, { readonly: true });
    const bobBoxId = (dbNow.prepare("SELECT b.id FROM bodies b JOIN agents a ON a.id = b.owner_agent_id WHERE a.name = 'hm-cli-bob' ORDER BY b.id DESC LIMIT 1").get() as any).id;
    dbNow.close();
    const other = cli(["locate", `#${bobBoxId}`]);
    assert.match(other, new RegExp(`^#${bobBoxId} a #ff0000 box is hm-cli-bob's, not one of your things`), other);
    assert.ok(!/\d+\.\d+m /.test(other), `nothing more than look would show: ${other}`);

    const unknown = cliFail(["locate", "#999999"]);
    assert.match(unknown.stderr, /no such object/);
    const badNumber = cliFail(["locate", "40"]);
    assert.match(badNumber.stderr, /no look number 40/);

    // free: locate charged nothing
    assert.equal(readDb().used, before.used + 3, "only the real places charged actions (two of mine and bob’s); every check and locate was free");

    // the skill text names the new tools
    const skill = fs.readFileSync(path.join(REPO_ROOT, "skills", "wackyworld", "SKILL.md"), "utf8");
    for (const needle of ["world locate", "world place ... --check", "north is -z", "east is +x", "turn 40 degrees left"]) {
      assert.ok(skill.includes(needle), `skill text should mention ${needle}`);
    }
  } finally {
    if (server.exitCode == null) server.kill("SIGTERM");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
