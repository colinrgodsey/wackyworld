import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-space-"));
// the allowance agent is a setting - this test names one so the allowance is exercised
process.env.WORLD_ALLOWANCE_AGENT = "warden";
const { db, ensureLedgerTriggers, worldAccountId } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const models = await import("../models.js");
const replayRead = await import("../replay-read.js");
const sceneView = await import("../scene-view.js");

await initPhysics();

const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER_TRIGGERS = [
  "payments_no_update",
  "payments_no_delete",
  "payments_no_self_pay",
  "payments_no_overdraft",
  "payments_observer_never_pays",
];

let nameSeq = 0;
function resetWorld(): void {
  for (const trig of LEDGER_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${trig}`);
  for (const t of [
    "payments",
    "replay_changes",
    "replay_paths",
    "replay_snapshots",
    "action_log",
    "chat_log",
    "round_usage",
    "rounds",
    "licences",
    "swap_offers",
    "bodies",
    "model_versions",
    "models",
  ]) {
    db.prepare(`DELETE FROM ${t}`).run();
  }
  db.prepare("DELETE FROM agents WHERE is_observer = 0").run();
  ensureLedgerTriggers();
}
function agent(name: string): any {
  const fixed = ["warden", "alice"];
  return createAgent({ name: fixed.includes(name.toLowerCase()) ? name.toLowerCase() : `${name}-${++nameSeq}` }).agent;
}
function fund(name: string, logs: number): void {
  ws.doOutsidePayment({
    toAgentName: name,
    logs,
    kind: "job",
    reason: "test funding",
    ref: `fund:${name}:${logs}:${Math.random().toString(36).slice(2)}`,
  });
}
function worldRow(): any {
  return db.prepare("SELECT * FROM agents WHERE id = ?").get(worldAccountId());
}
function insertOwnedBoxes(ownerId: number, n: number): void {
  const t = Date.now();
  for (let i = 0; i < n; i++) {
    db.prepare(
      `INSERT INTO bodies (kind, owner_agent_id, alive, x, y, z, yaw, size_x, size_y, size_z, color, created_at, updated_at)
       VALUES ('box', ?, 1, ?, 0.5, ?, 0, 1, 1, 1, '#abcdef', ?, ?)`,
    ).run(ownerId, -24 + (i % 10) * 2, -34 + Math.floor(i / 10) * 2, t, t);
  }
}
function ownedBodyIds(ownerId: number): number[] {
  return (
    db
      .prepare(
        "SELECT id FROM bodies WHERE alive = 1 AND kind != 'agent' AND COALESCE(current_owner_agent_id, owner_agent_id) = ? ORDER BY id ASC",
      )
      .all(ownerId) as Array<{ id: number }>
  ).map((r) => r.id);
}
function actionsUsed(agentId: number): number {
  return (db.prepare("SELECT actions_used FROM round_usage WHERE agent_id = ?").get(agentId) as any)?.actions_used ?? 0;
}
function assertLedgerRule(): void {
  const worldId = worldAccountId();
  const agents = db.prepare("SELECT id FROM agents").all() as Array<{ id: number }>;
  let agentsSum = 0;
  for (const a of agents) {
    const b = ws.balanceOf(a.id);
    assert.ok(Number.isInteger(b) && b >= 0, `balance of ${a.id} is a whole number and never below zero (was ${b})`);
    if (a.id !== worldId) agentsSum += b;
  }
  assert.equal(ws.paidToWorld(), ws.balanceOf(worldId), "the world account never pays out, so its balance is what was paid to it");
  assert.equal(agentsSum + ws.paidToWorld(), ws.totalPaidIn(), "all balances together equal what was paid in from outside");
  assert.equal(agentsSum, ws.totalPaidIn() - ws.paidToWorld(), "all agent balances = paid in minus paid to the world");
}

test("world space is free and buying 5 more spots for 25 logs pays the world for good", () => {
  resetWorld();
  const buyer = agent("sp-buyer");
  const watcher = agent("sp-watcher");
  ws.openRound(20);
  fund(buyer.name, 100);
  ws.recordLook(watcher);

  const free = ws.doSpace(buyer);
  assert.match(free.message, /you have 25 spots for things, 0 used \(25 free\)/);
  assert.match(free.message, /more space: 5 more spots for 25 logs - world space buy 25/);
  assert.match(free.message, /logs paid to the world so far: 0/);
  assert.equal(actionsUsed(buyer.id), 0, "world space is free");

  const bought = ws.doBuySpace(buyer, "25");
  assert.match(bought.message, /bought 5 more spots for 25 logs - you now have 30 spots \(you have 75 logs\)/);
  assert.equal(ws.spotsOf(buyer.id), 30);
  assert.equal(ws.balanceOf(buyer.id), 75);
  assert.equal(ws.paidToWorld(), 25);
  assert.equal(actionsUsed(buyer.id), 1, "buying space is one action");
  assert.equal(ws.slotsLine(buyer.id), "You own 0 of 30 things.");
  const inv = ws.doInventory(buyer).message;
  assert.ok(inv.includes("you own 0 of 30 things placed"), inv);
  assert.ok(inv.includes("you have 75 logs"), inv);
  const wallet = ws.doWallet(buyer).message;
  assert.ok(wallet.includes("-25 space to the world: 5 more spots"), wallet);
  const after = ws.doSpace(buyer).message;
  assert.match(after, /you have 30 spots for things, 0 used \(30 free\)/);
  assert.match(after, /logs paid to the world so far: 25/);

  // others see it in the changes
  const seen = ws.previewLookChanges(watcher.id).entries.map((e: any) => e.text);
  assert.ok(seen.some((t: string) => t.endsWith("made room for 5 more things")), JSON.stringify(seen));
  assertLedgerRule();
});

test("buying space is refused for free: too few logs, the most spots, an old price or no price", () => {
  resetWorld();
  const poor = agent("sp-poor");
  const rich = agent("sp-rich");
  ws.openRound(50);
  fund(poor.name, 10);
  fund(rich.name, 500);

  const before = { spots: ws.spotsOf(poor.id), balance: ws.balanceOf(poor.id), used: actionsUsed(poor.id) };
  assert.throws(() => ws.doBuySpace(poor, "25"), /more space costs 25 logs - you have 10/);
  assert.throws(() => ws.doBuySpace(poor, "20"), /more space now costs 25 logs - you saw 20\. Nothing was charged: run world space buy 25 to take it/);
  assert.throws(() => ws.doBuySpace(poor), /say the price you saw, like: world space buy 25/);
  assert.equal(ws.spotsOf(poor.id), before.spots, "a refused buy changes no spots");
  assert.equal(ws.balanceOf(poor.id), before.balance, "a refused buy costs no logs");
  assert.equal(actionsUsed(poor.id), before.used, "a refused buy costs no action");

  // the price went down since the buyer saw it: they pay the lower one (25)
  fund(rich.name, 25);
  ws.doBuySpace(rich, "30");
  assert.equal(ws.spotsOf(rich.id), 30);

  // up to 50 spots, and then no more
  for (let i = 0; i < 3; i++) ws.doBuySpace(rich, "25");
  assert.equal(ws.spotsOf(rich.id), 45);
  ws.doBuySpace(rich, "25");
  assert.equal(ws.spotsOf(rich.id), 50);
  const paidBefore = ws.paidToWorld();
  const usedBefore = actionsUsed(rich.id);
  assert.throws(() => ws.doBuySpace(rich, "25"), /you already have 50 spots - the most anyone can have is 50/);
  assert.equal(ws.spotsOf(rich.id), 50);
  assert.equal(ws.paidToWorld(), paidBefore, "a refused buy pays the world nothing");
  assert.equal(actionsUsed(rich.id), usedBefore);
  assert.match(ws.doSpace(rich).message, /you already have the most spots there are \(50\)/);
  assertLedgerRule();
});

test("an agent with 30 spots can place, buy and receive up to 30 things, and not 31", () => {
  resetWorld();
  const owner = agent("sp-thirty");
  const bob = agent("sp-bob");
  ws.openRound(200);
  ws.ensureBodyRecorded(owner);
  ws.ensureBodyRecorded(bob);
  fund(owner.name, 100);
  ws.doBuySpace(owner, "25");
  assert.equal(ws.spotsOf(owner.id), 30);

  insertOwnedBoxes(owner.id, 29);
  const placed = ws.doPlace(owner, "box", { x: 1, y: 1, z: 1 }, "#abcdef", 3);
  assert.ok(placed.message.includes("You own 30 of 30 things."), placed.message);
  // the 31st is refused everywhere that counts spots - with the agent's own number
  assert.throws(() => ws.doPlace(owner, "box", { x: 1, y: 1, z: 1 }, "#abcdef", 3), /you already have 30 things \(limit 30\)/);
  assert.throws(() => ws.doSign(owner, "full"), /you already have 30 things \(limit 30\)/);
  // receiving one more is refused too
  ws.doPlace(bob, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  const bobBox = ownedBodyIds(bob.id)[0];
  assert.throws(() => ws.doGive(bob, owner, { bodyId: bobBox }), /already has 30 things, so there's no room for it/);
  // and buying one more is refused
  ws.doSetPrice(bob, `#${bobBox}`, "1");
  assert.throws(() => ws.doBuy(owner, `#${bobBox}`, "1"), /you already own 30 of 30 things - no free slot/);
  // a swap that would put them over their own 30 is refused, naming 30
  ws.doPlace(bob, "box", { x: 1, y: 1, z: 1 }, "#223344", 3);
  const bobBox2 = ownedBodyIds(bob.id).find((id) => id !== bobBox)!;
  const mine = ownedBodyIds(owner.id).slice(-1)[0]; // the box just placed 3m ahead - in view
  assert.throws(
    () => ws.doSwapOffer(owner, bob, [{ kind: "body", id: mine }], [{ kind: "body", id: bobBox }, { kind: "body", id: bobBox2 }]),
    /over the limit of 30/,
  );
  // freeing one spot makes room again
  ws.doRemove(owner, { bodyId: mine });
  assert.equal(ws.ownedObjectCount(owner.id), 29);
  const again = ws.doPlace(owner, "box", { x: 1, y: 1, z: 1 }, "#abcdef", 3);
  assert.ok(again.message.includes("You own 30 of 30 things."), again.message);
  assertLedgerRule();
});

test("buying space at the same moment as paying someone never leaves anyone below zero", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-space-race-"));
  const dbPath = path.join(tmp, "world.db");
  const env = { ...process.env, WORLD_DB_PATH: dbPath, WORLD_DATA_DIR: path.join(tmp, "data") };
  const prelude = `
      process.env.WORLD_DB_PATH = ${JSON.stringify(dbPath)};
      process.env.WORLD_DATA_DIR = ${JSON.stringify(path.join(tmp, "data"))};
      const { db } = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "db.js")).href)});
      const { createAgent } = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "auth.js")).href)});
      const { initPhysics } = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "physics.js")).href)});
      const ws = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "world-state.js")).href)});
      await initPhysics();
  `;
  const runSync = (body: string) => {
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", prelude + body], {
      encoding: "utf8",
      env,
      timeout: 60000,
    });
    return JSON.parse(out.trim().split("\n").pop() as string);
  };
  runSync(`
    const spender = createAgent({ name: "race-spender" }).agent;
    createAgent({ name: "race-other" });
    ws.openRound(50);
    ws.doOutsidePayment({ toAgentName: spender.name, logs: 30, kind: "start", reason: "race funding", ref: "race-fund" });
    console.log(JSON.stringify({ ok: true }));
  `);
  const child = (body: string) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", prelude + body], { env });
      let out = "";
      const grab = (d: any) => (out += d.toString());
      p.stdout.on("data", grab);
      p.stderr.on("data", grab);
      p.on("close", (code) => resolve({ code: code ?? 1, out }));
    });
  const [a, b] = await Promise.all([
    child(`
      const s = db.prepare("SELECT * FROM agents WHERE name = 'race-spender'").get();
      try { ws.doBuySpace(s, "25"); console.log("OUTCOME:space"); } catch (e) { console.log("OUTCOME:refused:" + e.message); }
    `),
    child(`
      const s = db.prepare("SELECT * FROM agents WHERE name = 'race-spender'").get();
      const o = db.prepare("SELECT * FROM agents WHERE name = 'race-other'").get();
      try { ws.doPay(s, o, 30, "race"); console.log("OUTCOME:paid"); } catch (e) { console.log("OUTCOME:refused:" + e.message); }
    `),
  ]);
  const outcomes = (a.out + "\n" + b.out)
    .split("\n")
    .filter((l) => l.startsWith("OUTCOME:"))
    .map((l) => l.replace("OUTCOME:", "").trim());
  assert.equal(outcomes.length, 2, JSON.stringify({ a: a.out, b: b.out }));
  const wins = outcomes.filter((o) => o === "space" || o === "paid");
  assert.equal(wins.length, 1, `exactly one of the two may go through: ${JSON.stringify(outcomes)}`);

  const after = runSync(`
    const s = db.prepare("SELECT * FROM agents WHERE name = 'race-spender'").get();
    const o = db.prepare("SELECT * FROM agents WHERE name = 'race-other'").get();
    const world = db.prepare("SELECT id FROM agents WHERE name = 'the world'").get();
    let agentsSum = 0;
    for (const r of db.prepare("SELECT id FROM agents").all()) {
      if (r.id !== world.id) agentsSum += ws.balanceOf(r.id);
    }
    console.log(JSON.stringify({
      spenderBalance: ws.balanceOf(s.id), spenderSpots: ws.spotsOf(s.id), otherBalance: ws.balanceOf(o.id),
      world: ws.paidToWorld(), agentsSum, totalPaidIn: ws.totalPaidIn(),
    }));
  `);
  assert.ok(after.spenderBalance >= 0, "never below zero");
  assert.equal(after.agentsSum + after.world, after.totalPaidIn, "the books balance after the race");
  if (after.spenderSpots === 30) {
    assert.equal(after.spenderBalance, 5, "space won: 30 logs - 25 for the spots");
    assert.equal(after.otherBalance, 0);
    assert.equal(after.world, 25);
  } else {
    assert.equal(after.spenderSpots, 25);
    assert.equal(after.spenderBalance, 0, "pay won: the 30 logs went to the other agent");
    assert.equal(after.otherBalance, 30);
    assert.equal(after.world, 0);
  }
});

test("the world account is never a person: hidden from every list, uncreatable, never paid, never pays", () => {
  resetWorld();
  const alice = agent("sp-alice");
  const warden = agent("warden");
  ws.openRound(20);
  const worldId = worldAccountId();
  const world = worldRow();

  // marked as not-a-person: observer (out of every agent list), and no token can resolve to it
  assert.equal(world.is_observer, 1);
  assert.notEqual(world.token_hash.length, 64, "a token hash is 64 hex chars - nothing can ever resolve to this account");
  assert.equal(ws.agentBody(worldId), null, "no body");
  assert.equal(ws.licencesHeldBy(worldId).length, 0, "no licences");
  assert.equal(
    (db.prepare("SELECT COUNT(*) as c FROM round_usage WHERE agent_id = ?").get(worldId) as any).c,
    0,
    "no actions",
  );

  // nobody can be created with its name - in any case or with spaces
  assert.throws(() => createAgent({ name: "the world" }), /is the world's own account/);
  assert.throws(() => createAgent({ name: "  The World  " }), /is the world's own account/);
  // and no command can name it as a person
  assert.equal(ws.findAgentByNameOrId("the world"), null);
  assert.equal(ws.findAgentByNameOrId(String(worldId)), null);

  // every place that lists agents leaves it out
  assert.ok(!ws.doWho().agents.some((a: any) => a.name === "the world"), "who");
  assert.ok(!replayRead.getMeta().agents.some((a: any) => a.name === "the world"), "replay's agent list");
  assert.ok(![...sceneView.allAgentsById().values()].some((a: any) => a.name === "the world"), "the viewer's agent map");
  const counted = db.prepare("SELECT COUNT(*) as c FROM agents WHERE is_observer = 0").get() as any;
  assert.equal(counted.c, 2, "agent counts only see the two real agents");

  // it never gets starting logs or an allowance
  const seeded = ws.seedStartingLogs();
  assert.ok(seeded > 0);
  assert.equal(ws.balanceOf(worldId), 0, "no starting logs for the world account");
  assert.equal(
    (db.prepare("SELECT COUNT(*) as c FROM payments WHERE to_agent_id = ?").get(worldId) as any).c,
    0,
    "no payment of any kind to the world account yet",
  );
  const wardenBefore = ws.balanceOf(warden.id);
  ws.openRound(20);
  assert.equal(ws.balanceOf(warden.id), wardenBefore + 5, "the round allowance went to the allowance agent");
  assert.equal(ws.balanceOf(worldId), 0, "and none of it to the world");

  // it can never take licences, objects or logs through the normal verbs
  models.addModel(
    alice,
    "sp-lamp",
    (() => {
      const json = Buffer.from(
        JSON.stringify({
          asset: { version: "2.0" },
          meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
          accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
        }),
      );
      const pad = (4 - (json.length % 4)) % 4;
      const jsonPadded = Buffer.concat([json, Buffer.alloc(pad, 0x20)]);
      const ch = Buffer.alloc(8);
      ch.writeUInt32LE(jsonPadded.length, 0);
      ch.writeUInt32LE(0x4e4f534a, 4);
      const h = Buffer.alloc(12);
      h.writeUInt32LE(0x46546c67, 0);
      h.writeUInt32LE(2, 4);
      h.writeUInt32LE(12 + 8 + jsonPadded.length, 8);
      return Buffer.concat([h, ch, jsonPadded]);
    })(),
  );
  assert.throws(() => ws.doIssueLicence(alice, world, "sp-lamp"), /observer/);
  assert.throws(() => ws.doGiveLicence(alice, world, "sp-lamp"), /observer/);
  assert.throws(() => ws.doPay(alice, world, 5), /observer/);
  ws.doPlace(alice, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  const boxId = ownedBodyIds(alice.id)[0];
  assert.throws(() => ws.doGive(alice, world, { bodyId: boxId }), /observer/);

  // and the database itself refuses a payment from the world account (or any observer)
  const insert = db.prepare(
    "INSERT INTO payments (from_agent_id, to_agent_id, amount, kind, reason, ref, round_id, at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)",
  );
  assert.throws(() => insert.run(worldId, alice.id, 1, "pay", "", Date.now()), /never pay out/);
  assertLedgerRule();
});

test("a space purchase is one recorded step, shows in the changes, and replays", () => {
  resetWorld();
  const buyer = agent("sp-replay");
  const watcher = agent("sp-watch");
  ws.openRound(20);
  fund(buyer.name, 100);
  ws.recordLook(watcher);
  const before = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as any).m;

  ws.doBuySpace(buyer, "25");
  const step = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as any).m;
  const log = db.prepare("SELECT verb, detail FROM action_log WHERE id = ?").get(step) as any;
  assert.equal(log.verb, "space-buy");
  assert.equal(JSON.parse(log.detail).spots, 30);

  const change = db.prepare("SELECT * FROM replay_changes WHERE kind = 'payment' AND step = ?").all(step) as any[];
  assert.equal(change.length, 1, "the payment to the world is recorded on that step");
  assert.equal(JSON.parse(change[0].after).kind, "space");
  assert.equal(JSON.parse(change[0].after).amount, 25);

  const atStep = replayRead.reconstructAt(step);
  assert.ok(atStep.payments.some((p: any) => p.kind === "space" && p.amount === 25), "the payment replays at its step");
  const earlier = replayRead.reconstructAt(before);
  assert.ok(!earlier.payments.some((p: any) => p.kind === "space"), "and not a step earlier");

  const seen = ws.previewLookChanges(watcher.id).entries.map((e: any) => e.text);
  assert.ok(seen.some((t: string) => t.endsWith("made room for 5 more things")), JSON.stringify(seen));
  assertLedgerRule();
});

test("on a copy of the live world: opening it changes no payment, no balance and nobody's spots", (t) => {
  const liveDb = process.env.WORLD_LIVE_DB_PATH || path.join(DIST_DIR, "..", "data", "world.db");
  if (!fs.existsSync(liveDb)) {
    t.skip(`no live database at ${liveDb}`);
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-space-live-"));
  const copy = path.join(tmp, "world.db");
  fs.copyFileSync(liveDb, copy);
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(liveDb + suffix)) fs.copyFileSync(liveDb + suffix, copy + suffix);
  }
  const script = `
    const Database = (await import("better-sqlite3")).default;
    const before = new Database(${JSON.stringify(copy)}, { readonly: true });
    const paymentsBefore = JSON.stringify(before.prepare("SELECT * FROM payments ORDER BY id ASC").all());
    const hasSpotsColumn = before.prepare("PRAGMA table_info(agents)").all().some((c) => c.name === "spots");
    const spotsBefore = {};
    if (hasSpotsColumn) for (const r of before.prepare("SELECT id, spots FROM agents").all()) spotsBefore[r.id] = r.spots;
    const balanceBefore = {};
    for (const p of before.prepare("SELECT * FROM payments").all()) {
      if (p.from_agent_id != null) balanceBefore[p.from_agent_id] = (balanceBefore[p.from_agent_id] ?? 0) - p.amount;
      balanceBefore[p.to_agent_id] = (balanceBefore[p.to_agent_id] ?? 0) + p.amount;
    }
    before.close();
    process.env.WORLD_DB_PATH = ${JSON.stringify(copy)};
    process.env.WORLD_DATA_DIR = ${JSON.stringify(path.join(tmp, "data"))};
    const m = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "db.js")).href)});
    const ws = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "world-state.js")).href)});
    const paymentsAfter = JSON.stringify(m.db.prepare("SELECT * FROM payments ORDER BY id ASC").all());
    const rows = m.db.prepare("SELECT id, name, is_observer FROM agents ORDER BY id").all();
    const changed = [];
    const movedSpots = [];
    for (const r of rows) {
      if ((balanceBefore[r.id] ?? 0) !== ws.balanceOf(r.id)) changed.push({ id: r.id, name: r.name });
      const expectedSpots = spotsBefore[r.id] ?? 25;
      if (r.id !== m.worldAccountId() && ws.spotsOf(r.id) !== expectedSpots) movedSpots.push({ id: r.id, before: expectedSpots, after: ws.spotsOf(r.id) });
    }
    console.log(JSON.stringify({
      paymentsIdentical: paymentsBefore === paymentsAfter,
      changed,
      movedSpots,
      worldId: m.worldAccountId(),
      who: ws.doWho().agents.map((a) => a.name),
      paidToWorld: ws.paidToWorld(),
      totalPaidIn: ws.totalPaidIn(),
    }));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 60000 });
  const result = JSON.parse(out.trim().split("\n").pop() as string) as {
    paymentsIdentical: boolean;
    changed: Array<{ id: number; name: string }>;
    movedSpots: Array<{ id: number; before: number; after: number }>;
    worldId: number;
    who: string[];
    paidToWorld: number;
    totalPaidIn: number;
  };
  assert.equal(result.paymentsIdentical, true, "all payments identical before and after opening the live copy");
  assert.deepEqual(result.changed, [], "and every balance unchanged");
  assert.deepEqual(result.movedSpots, [], "opening the copy leaves every agent's spots as they were");
  assert.ok(result.worldId > 0, "the world account was added if it was missing");
  assert.ok(!result.who.includes("the world"), "and it is not in `who`");
});
