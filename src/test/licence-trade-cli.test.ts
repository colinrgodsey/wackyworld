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

test("a full trade played only through the CLI: the maker's licence for a thing, look/inventory/swap list find it, retire between, one licence per copy", { timeout: 240000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-trade-cli-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const adminToken = "test-admin-trade-cli";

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
    const makerTf = await mk("cli-maker");
    const takerTf = await mk("cli-taker");
    const r = await adminPost("/api/admin/open-round", { actionsPerAgent: 30 });
    assert.ok(r.ok, JSON.stringify(r));

    // ---- the whole trade is played with the world CLI alone (the skill text is the only docs) ----
    const cli = (tf: string, args: string[], input?: Buffer): string =>
      execFileSync(process.execPath, [path.join(REPO_ROOT, "bin", "world.mjs"), ...args, "--token-file", tf], {
        env: { ...process.env, WORLD_URL: base },
        encoding: "utf8",
        input,
      });
    const cliFail = (tf: string, args: string[]): { stderr: string } => {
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
    const lookEntries = (out: string) => {
      const entries: Array<{ number: number; id: number; text: string }> = [];
      for (const raw of out.split("\n")) {
        const m = /^-\s*(\d+)\.\s+#(\d+)\s+(.*)$/.exec(raw.trim());
        if (m) entries.push({ number: Number(m[1]), id: Number(m[2]), text: m[3] });
      }
      return entries;
    };

    // both look first (this gives each of them a body)
    assert.ok(cli(makerTf, ["look"]).includes("looked"));
    assert.ok(cli(takerTf, ["look"]).includes("looked"));

    // the maker uploads a design (free)
    const added = cli(makerTf, ["model", "add", "trade-lamp"], minimalGlb());
    assert.match(added, /uploaded trade-lamp v1/);

    // the taker puts a thing down and finds it with look and inventory
    cli(takerTf, ["place", "--shapeKind", "box", "--sizeX", "1", "--sizeY", "1", "--sizeZ", "1", "--color", "#3366aa", "--distanceAhead", "3"]);
    const takerLook1 = cli(takerTf, ["look"]);
    const boxEntry = lookEntries(takerLook1).find((e) => e.text.includes("#3366aa box") && e.text.includes("(yours)"));
    assert.ok(boxEntry, `the taker should see its own box with an id: ${takerLook1}`);
    assert.ok(/^\d+\. #\d+ /.test(`${boxEntry!.number}. #${boxEntry!.id} `), "look lines show number and id");
    const inv1 = cli(takerTf, ["inventory"]);
    assert.ok(inv1.includes(`#${boxEntry!.id}`), `inventory shows the thing's id: ${inv1}`);
    assert.ok(inv1.includes("no licences in your inventory"), inv1);

    // the taker offers the thing for a licence named by design
    const offer = cli(takerTf, ["swap", "offer", "cli-maker", "--give", `body:#${boxEntry!.id}`, "--want", "licence:trade-lamp"]);
    const offerId = Number(/offer #(\d+)/.exec(offer)![1]);
    assert.ok(offer.includes("a licence for trade-lamp"), offer);

    // the maker hears about it at the top of look, sees it in swap list, and accepts
    const makerLook = cli(makerTf, ["look"]);
    assert.match(makerLook.split("\n")[0], new RegExp(`offered you a swap \\(offer #${offerId}\\)`), makerLook.split("\n")[0]);
    const list = cli(makerTf, ["swap", "list"]);
    assert.ok(list.includes(`offer #${offerId}`), list);
    assert.ok(list.includes("from cli-taker to you"), list);
    assert.ok(list.includes("a licence for trade-lamp"), list);
    const accepted = cli(makerTf, ["swap", "accept", String(offerId)]);
    assert.match(accepted, /accepted swap #\d+ with cli-taker/);

    // the maker has the thing; the taker has the licence in inventory and a personal notice
    const makerInv = cli(makerTf, ["inventory"]);
    assert.ok(makerInv.includes(`#${boxEntry!.id}`), `the maker should own the box now: ${makerInv}`);
    const takerLook2 = cli(takerTf, ["look"]);
    assert.match(takerLook2.split("\n")[0], /cli-maker accepted your swap offer/, takerLook2.split("\n")[0]);
    const takerLook3 = cli(takerTf, ["look"]);
    assert.ok(!takerLook3.split("\n")[0].includes("accepted your swap offer"), "the personal notice is shown once");
    const takerInv2 = cli(takerTf, ["inventory"]);
    assert.ok(takerInv2.includes("1x trade-lamp"), `the taker holds the licence now: ${takerInv2}`);
    assert.ok(!takerInv2.includes(`#${boxEntry!.id}`), "the box left the taker's inventory");

    // the taker places the design with the licence (one of the 25 slots)
    const placed = cli(takerTf, ["place", "--model", "trade-lamp", "--scale", "1", "--distanceAhead", "2"]);
    assert.match(placed, /placed trade-lamp \(made by cli-maker\)/);
    const takerLook4 = cli(takerTf, ["look"]);
    const copyEntry = lookEntries(takerLook4).find((e) => e.text.includes("trade-lamp") && e.text.includes("(yours)"));
    assert.ok(copyEntry, `the placed copy shows in look with its id: ${takerLook4}`);
    assert.ok(cli(takerTf, ["inventory"]).includes("no licences in your inventory"), "the licence is standing in the world now");

    // ---- the maker retires the design between offer and acceptance ----
    cli(takerTf, ["place", "--shapeKind", "box", "--sizeX", "1", "--sizeY", "1", "--sizeZ", "1", "--color", "#884422", "--distanceAhead", "3"]);
    const box2 = lookEntries(cli(takerTf, ["look"])).find((e) => e.text.includes("#884422 box") && e.text.includes("(yours)"));
    assert.ok(box2, "second box visible with an id");
    const offer2 = cli(takerTf, ["swap", "offer", "cli-maker", "--give", `body:#${box2!.id}`, "--want", "licence:trade-lamp"]);
    const offer2Id = Number(/offer #(\d+)/.exec(offer2)![1]);
    const asked = cli(makerTf, ["model", "remove", "trade-lamp"]);
    assert.match(asked, /will remove 0 of your own placed things/, asked);
    const retired = cli(makerTf, ["model", "remove", "trade-lamp", "--yes"]);
    assert.match(retired, /retired trade-lamp/);
    const refused = cliFail(makerTf, ["swap", "accept", String(offer2Id)]);
    assert.match(refused.stderr, /can't go through/, refused.stderr);
    assert.match(refused.stderr, /retired/, refused.stderr);
    // nothing moved: the second box is still the taker's, the maker has no second box
    const takerInv3 = cli(takerTf, ["inventory"]);
    assert.ok(takerInv3.includes(`#${box2!.id}`), "the second box stayed with the taker");
    const makerInv3 = cli(makerTf, ["inventory"]);
    assert.ok(!makerInv3.includes(`#${box2!.id}`), "the maker did not get the second box");
    assert.ok(makerInv3.includes(`#${boxEntry!.id}`), "the maker still holds the traded box");

    // both looks stay under 4 KB
    for (const tf of [makerTf, takerTf]) {
      const out = cli(tf, ["look"]);
      assert.ok(Buffer.byteLength(out, "utf8") < 4096, `look stays under 4 KB (was ${Buffer.byteLength(out, "utf8")})`);
    }

    // the skill text is the only docs the two agents had - it has to name what they used
    const skill = fs.readFileSync(path.join(REPO_ROOT, "skills", "wackyworld", "SKILL.md"), "utf8");
    for (const needle of ["world swap offer", "world swap list", "world swap accept", "world inventory", "licence:<model name>", "world model remove", "#145"]) {
      assert.ok(skill.includes(needle), `skill text should mention ${needle}`);
    }

    // ---- after everything: one licence per copy ----
    await new Promise<void>((resolve) => {
      server.once("exit", () => resolve());
      server.kill();
    });
    const db = new Database(path.join(tmp, "world.db"), { readonly: true });
    try {
      const aliveModels = db
        .prepare(
          `SELECT b.id as id, COALESCE(b.current_owner_agent_id, b.owner_agent_id) as owner, mv.model_id as model_id
           FROM bodies b JOIN model_versions mv ON mv.id = b.model_version_id
           WHERE b.alive = 1 AND b.kind = 'model'`,
        )
        .all() as Array<{ id: number; owner: number; model_id: number }>;
      const licences = db.prepare("SELECT * FROM licences").all() as Array<{ id: number; model_id: number; holder_agent_id: number; body_id: number | null }>;
      assert.equal(aliveModels.length, 1, "exactly the taker's placed copy stands");
      assert.equal(licences.length, 1, "one licence per copy, nothing doubled or left over");
      assert.equal(licences[0].body_id, aliveModels[0].id, "the licence is bound to the copy");
      assert.equal(licences[0].holder_agent_id, aliveModels[0].owner, "and held by its owner");
      assert.equal(licences[0].model_id, aliveModels[0].model_id);
      const orphan = db
        .prepare(
          "SELECT l.id FROM licences l LEFT JOIN bodies b ON b.id = l.body_id WHERE l.body_id IS NOT NULL AND (b.id IS NULL OR b.alive != 1)",
        )
        .all();
      assert.equal(orphan.length, 0);
      const box1Owner = db
        .prepare("SELECT COALESCE(current_owner_agent_id, owner_agent_id) as o FROM bodies WHERE id = ?")
        .get(boxEntry!.id) as any;
      const box2Owner = db
        .prepare("SELECT COALESCE(current_owner_agent_id, owner_agent_id) as o FROM bodies WHERE id = ?")
        .get(box2!.id) as any;
      const makerId = (db.prepare("SELECT id FROM agents WHERE name = 'cli-maker'").get() as any).id;
      const takerId = (db.prepare("SELECT id FROM agents WHERE name = 'cli-taker'").get() as any).id;
      assert.equal(box1Owner.o, makerId, "the traded box is the maker's");
      assert.equal(box2Owner.o, takerId, "the second box stayed the taker's");
      const retiredRow = db.prepare("SELECT removed_at FROM models WHERE name = 'trade-lamp'").get() as any;
      assert.ok(retiredRow.removed_at != null, "the design was retired");
    } finally {
      db.close();
    }
  } finally {
    if (server.exitCode == null) server.kill();
  }
});
