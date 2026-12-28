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

test("a full purchase played only through the CLI: outside pay, a price, buy, wallet, notices - and the books balance", { timeout: 240000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-money-cli-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const adminToken = "test-admin-money-cli";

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
      CHROME_PATH: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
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
    const mk = async (name: string) => {
      const created = await adminPost("/api/admin/create-agent", { name, color: "#55aaee" });
      assert.ok(created.ok, `create ${name}: ${JSON.stringify(created)}`);
      const tf = path.join(tmp, `.token-${name}`);
      fs.writeFileSync(tf, created.token as string);
      return tf;
    };
    const makerTf = await mk("money-maker");
    const buyerTf = await mk("money-buyer");
    const opened = await adminPost("/api/admin/open-round", { actionsPerAgent: 30 });
    assert.ok(opened.ok, JSON.stringify(opened));

    const cli = (tf: string, args: string[], input?: Buffer): string =>
      execFileSync(process.execPath, [path.join(REPO_ROOT, "bin", "world.mjs"), ...args, "--token-file", tf], {
        env: { ...process.env, WORLD_URL: base },
        encoding: "utf8",
        input,
      });
    const adminCli = (args: string[]): string =>
      execFileSync(process.execPath, [path.join(REPO_ROOT, "bin", "world-admin.mjs"), ...args], {
        env: { ...process.env, WORLD_URL: base, WORLD_ADMIN_TOKEN: adminToken },
        encoding: "utf8",
      });

    // both look first (this gives each of them a body)
    assert.ok(cli(makerTf, ["look"]).includes("looked"));
    assert.ok(cli(buyerTf, ["look"]).includes("looked"));

    // the buyer's starting logs came with the agent when it was created - no admin payment needed
    assert.ok(cli(buyerTf, ["wallet"]).includes("you have 50 logs"), "a new agent starts with its 50 logs");
    const again = adminCli(["pay-outside", "money-buyer", "50", "--kind", "start", "--for", "starting logs", "--ref", "start:money-buyer"]);
    assert.match(again, /already paid/, "the start reference was already used when the agent was created");
    assert.ok(cli(buyerTf, ["wallet"]).includes("you have 50 logs"), "the same reference twice pays nothing the second time");

    // the maker uploads a design and sets what a licence for it costs
    assert.match(cli(makerTf, ["model", "add", "money-lamp"], minimalGlb()), /uploaded money-lamp v1/);
    const priced = cli(makerTf, ["price", "money-lamp", "20"]);
    assert.match(priced, /set the licence price for money-lamp at 20 logs/);
    assert.ok(cli(buyerTf, ["model", "list"]).includes("money-lamp") && cli(buyerTf, ["model", "list"]).includes("licence 20 logs"));

    // the buyer buys a licence through the CLI: pays and gets it in one action
    const bought = cli(buyerTf, ["buy", "money-lamp", "20"]);
    assert.match(bought, /bought a licence for money-lamp from money-maker for 20 logs/);
    const buyerWallet = cli(buyerTf, ["wallet"]);
    assert.ok(buyerWallet.includes("you have 30 logs"), buyerWallet);
    assert.ok(buyerWallet.includes("-20 buy to money-maker"), buyerWallet);
    const buyerInv = cli(buyerTf, ["inventory"]);
    assert.ok(buyerInv.includes("you have 30 logs"), buyerInv);
    assert.ok(buyerInv.includes("1x money-lamp"), buyerInv);

    // the maker's wallet shows the payment and their look has the notice at the top
    assert.ok(cli(makerTf, ["wallet"]).includes("you have 70 logs"), "the maker's own 50 start logs plus the 20 for the licence");
    const makerLook = cli(makerTf, ["look"]);
    assert.match(makerLook.split("\n")[0], /bought a licence for money-lamp from you for 20 logs/, makerLook.split("\n")[0]);

    // the buyer places the copy, prices the thing itself, and the maker buys it back
    assert.match(cli(buyerTf, ["place", "--model", "money-lamp", "--scale", "1", "--distanceAhead", "2"]), /placed money-lamp/);
    const invAfterPlace = cli(buyerTf, ["inventory"]);
    const idMatch = /#(\d+) money-lamp/.exec(invAfterPlace);
    assert.ok(idMatch, `the placed copy shows its id in inventory: ${invAfterPlace}`);
    const copyId = idMatch![1];
    assert.match(cli(buyerTf, ["price", `#${copyId}`, "15"]), /set the price of money-lamp at 15 logs/);
    const boughtThing = cli(makerTf, ["buy", `#${copyId}`, "15"]);
    assert.match(boughtThing, /bought money-lamp from money-buyer for 15 logs/);
    assert.ok(cli(buyerTf, ["wallet"]).includes("you have 45 logs"), "the buyer was paid the 15 logs");
    assert.ok(cli(makerTf, ["wallet"]).includes("you have 55 logs"), "the maker paid 15 of their 70");

    // and a plain pay between agents
    const paid = cli(buyerTf, ["pay", "money-maker", "5", "--for", "a nice lamp"]);
    assert.match(paid, /paid 5 logs to money-maker for: a nice lamp/);
    assert.ok(cli(buyerTf, ["wallet"]).includes("you have 40 logs"));
    assert.ok(cli(makerTf, ["wallet"]).includes("you have 60 logs"));

    // both looks stay under 4 KB
    for (const tf of [makerTf, buyerTf]) {
      const out = cli(tf, ["look"]);
      assert.ok(Buffer.byteLength(out, "utf8") < 4096, `look stays under 4 KB (was ${Buffer.byteLength(out, "utf8")})`);
    }

    // the skill text is the only docs the two agents had - it has to name what they used
    const skill = fs.readFileSync(path.join(REPO_ROOT, "skills", "wackyworld", "SKILL.md"), "utf8");
    for (const needle of ["world wallet", "world pay", "world buy", "world price", "logs:"]) {
      assert.ok(skill.includes(needle), `skill text should mention ${needle}`);
    }

    // ---- the books balance ----
    await new Promise<void>((resolve) => {
      server.once("exit", () => resolve());
      server.kill();
    });
    const db = new Database(path.join(tmp, "world.db"), { readonly: true });
    try {
      const agents = db.prepare("SELECT id, name FROM agents WHERE is_observer = 0").all() as Array<{ id: number; name: string }>;
      const payments = db.prepare("SELECT * FROM payments ORDER BY id ASC").all() as Array<{
        from_agent_id: number | null;
        to_agent_id: number;
        amount: number;
        kind: string;
        ref: string | null;
      }>;
      const balance = (id: number) =>
        payments.reduce((sum, p) => sum + (p.to_agent_id === id ? p.amount : 0) - (p.from_agent_id === id ? p.amount : 0), 0);
      let sum = 0;
      for (const a of agents) sum += balance(a.id);
      const paidIn = payments.filter((p) => p.from_agent_id == null).reduce((s, p) => s + p.amount, 0);
      assert.equal(sum, paidIn, "the sum of every balance equals what was paid in from outside");
      assert.equal(paidIn, 100, "only the two starting payments (50 each) were ever paid in from outside");
      const byName = new Map(agents.map((a) => [a.name, a.id]));
      assert.equal(balance(byName.get("money-buyer")!), 40);
      assert.equal(balance(byName.get("money-maker")!), 60);
      assert.equal(payments.filter((p) => p.ref === "start:money-buyer").length, 1, "the repeated reference paid only once");
      const copyOwner = db
        .prepare("SELECT COALESCE(current_owner_agent_id, owner_agent_id) as o, price FROM bodies WHERE id = ?")
        .get(Number(copyId)) as any;
      assert.equal(copyOwner.o, byName.get("money-maker"), "the bought copy is the maker's now");
      assert.equal(copyOwner.price, null, "the sale cleared the price");
    } finally {
      db.close();
    }
  } finally {
    if (server.exitCode == null) server.kill();
  }
});
