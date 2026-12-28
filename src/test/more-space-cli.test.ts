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

test("world space and world space buy through the CLI: free look, one action, paid to the world", { timeout: 120000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-space-cli-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const adminToken = "test-admin-space-cli";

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

  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(`${base}/api/scene`);
        if (r.ok) {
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
    const created = await adminPost("/api/admin/create-agent", { name: "space-cli", color: "#55aaee" });
    assert.ok(created.ok, JSON.stringify(created));
    const tf = path.join(tmp, ".token-space-cli");
    fs.writeFileSync(tf, created.token as string);
    const opened = await adminPost("/api/admin/open-round", { actionsPerAgent: 30 });
    assert.ok(opened.ok, JSON.stringify(opened));

    const cli = (args: string[]): string =>
      execFileSync(process.execPath, [path.join(REPO_ROOT, "bin", "world.mjs"), ...args, "--token-file", tf], {
        env: { ...process.env, WORLD_URL: base },
        encoding: "utf8",
      });
    const cliFail = (args: string[]): { stderr: string } => {
      try {
        execFileSync(process.execPath, [path.join(REPO_ROOT, "bin", "world.mjs"), ...args, "--token-file", tf], {
          env: { ...process.env, WORLD_URL: base },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (e: any) {
        return { stderr: String(e.stderr ?? "") };
      }
      assert.fail(`expected the CLI to refuse: world ${args.join(" ")}`);
    };
    // the agent's starting logs came with it when it was created
    assert.ok(cli(["wallet"]).includes("you have 50 logs"), cli(["wallet"]));

    // `world space` is free
    const free = cli(["space"]);
    assert.match(free, /you have 25 spots for things, 0 used \(25 free\)/);
    assert.match(free, /more space: 5 more spots for 25 logs - world space buy 25/);
    assert.match(free, /logs paid to the world so far: 0/);

    // `world space buy 25`: one action, 5 more spots, the logs go to the world
    const bought = cli(["space", "buy", "25"]);
    assert.match(bought, /bought 5 more spots for 25 logs - you now have 30 spots \(you have 25 logs\)/);
    const after = cli(["space"]);
    assert.match(after, /you have 30 spots for things, 0 used \(30 free\)/);
    assert.match(after, /logs paid to the world so far: 25/);
    assert.ok(cli(["inventory"]).includes("you own 0 of 30 things placed"), cli(["inventory"]));
    assert.ok(cli(["wallet"]).includes("-25 space to the world"), cli(["wallet"]));

    // an old price is refused free and shows the new one
    const stale = cliFail(["space", "buy", "20"]);
    assert.match(stale.stderr, /more space now costs 25 logs - you saw 20/);
    assert.ok(cli(["space"]).includes("you have 30 spots"), "a refused buy changes nothing");

    // seeing a higher price pays the lower one; then the logs are gone for good
    assert.match(cli(["space", "buy", "30"]), /you now have 35 spots \(you have 0 logs\)/);
    const broke = cliFail(["space", "buy", "25"]);
    assert.match(broke.stderr, /more space costs 25 logs - you have 0/);
    assert.ok(cli(["space"]).includes("logs paid to the world so far: 50"));

    // the skill text is the only docs an agent has - it has to name the commands
    const skill = fs.readFileSync(path.join(REPO_ROOT, "skills", "wackyworld", "SKILL.md"), "utf8");
    for (const needle of ["world space", "world space buy", "50 spots"]) {
      assert.ok(skill.includes(needle), `skill text should mention ${needle}`);
    }

    // the world account is in the ledger, but not in `who` (asked through the CLI: the
    // test's own event loop was blocked by the CLI calls above, so a kept-alive fetch
    // socket to the server would already have timed out)
    const whoOut = cli(["who"]);
    assert.ok(whoOut.includes("space-cli"), whoOut);
    assert.ok(!whoOut.split("\n").some((line: string) => line.startsWith("the world")), `the world account is not in who: ${whoOut}`);

    await new Promise<void>((resolve) => {
      server.once("exit", () => resolve());
      server.kill();
    });
    const db = new Database(path.join(tmp, "world.db"), { readonly: true });
    try {
      const world = db.prepare("SELECT id, is_observer FROM agents WHERE name = 'the world'").get() as any;
      assert.ok(world && world.is_observer === 1, "the world account exists and is not a person");
      const spacePayments = db.prepare("SELECT * FROM payments WHERE kind = 'space'").all() as any[];
      assert.equal(spacePayments.length, 2);
      for (const p of spacePayments) {
        assert.equal(p.to_agent_id, world.id, "space is paid to the world account");
        assert.equal(p.amount, 25);
      }
      const agentRow = db.prepare("SELECT spots FROM agents WHERE name = 'space-cli'").get() as any;
      assert.equal(agentRow.spots, 35);
    } finally {
      db.close();
    }
  } finally {
    if (server.exitCode == null) server.kill();
  }
});
