import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-money-"));
// the allowance agent is a setting - this test names one so the allowance is exercised
process.env.WORLD_ALLOWANCE_AGENT = "warden";
const { db, ensureLedgerTriggers, worldAccountId } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const models = await import("../models.js");

await initPhysics();

const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let nameSeq = 0;
const LEDGER_TRIGGERS = ["payments_no_update", "payments_no_delete", "payments_no_self_pay", "payments_no_overdraft", "payments_observer_never_pays"];
function resetWorld() {
  // The database itself refuses DELETE on the ledger, so a test reset
  // drops the triggers for the clear and puts back the very same ones afterwards.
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
function packGlb(json: unknown): Buffer {
  const jsonBuf = Buffer.from(JSON.stringify(json), "utf8");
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
function upload(maker: any, name: string) {
  return models.addModel(
    maker,
    name,
    packGlb({
      asset: { version: "2.0" },
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
      accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
    }),
  );
}
function fund(name: string, logs: number, kind = "job", refPrefix = "fund"): void {
  ws.doOutsidePayment({
    toAgentName: name,
    logs,
    kind,
    reason: "test funding",
    ref: `${refPrefix}:${name}:${logs}:${Math.random().toString(36).slice(2)}`,
  });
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
function ownerOfBody(bodyId: number): number | null {
  const b = db.prepare("SELECT COALESCE(current_owner_agent_id, owner_agent_id) as o FROM bodies WHERE id = ?").get(bodyId) as any;
  return b?.o ?? null;
}
function offerIdOf(result: any): number {
  const m = /offer #(\d+)/.exec(result.message);
  assert.ok(m, result.message);
  return Number(m![1]);
}
function insertOwnedBoxes(ownerId: number, n: number): void {
  const t = Date.now();
  for (let i = 0; i < n; i++) {
    db.prepare(
      `INSERT INTO bodies (kind, owner_agent_id, alive, x, y, z, yaw, size_x, size_y, size_z, color, created_at, updated_at)
       VALUES ('box', ?, 1, ?, 0.5, ?, 0, 1, 1, 1, '#abcdef', ?, ?)`,
    ).run(ownerId, 30 + i * 2, 30, t, t);
  }
}
/** Every balance must be the sum of the ledger. all
 * agents' balances together, plus the world account's balance, equal exactly what was
 * paid in from outside the world - so all agent balances = paid in minus paid to the
 * world. */
function assertMoneyInvariant(): void {
  const worldId = worldAccountId();
  const agents = db.prepare("SELECT id FROM agents").all() as Array<{ id: number }>;
  let agentsSum = 0;
  let worldSum = 0;
  const pass = ws.allBalances();
  for (const a of agents) {
    const b = ws.balanceOf(a.id);
    assert.ok(Number.isInteger(b), `balance of ${a.id} is a whole number of logs`);
    assert.ok(b >= 0, `balance of ${a.id} must never go below zero (was ${b})`);
    assert.equal(pass.get(a.id) ?? 0, b, "the one-pass balance sum agrees");
    if (a.id === worldId) worldSum = b;
    else agentsSum += b;
  }
  assert.equal(worldSum, ws.paidToWorld(), "the world account's balance is what was paid to the world");
  assert.equal(agentsSum + worldSum, ws.totalPaidIn(), "all balances together equal what was paid in from outside");
  assert.equal(agentsSum, ws.totalPaidIn() - ws.paidToWorld(), "all agent balances = paid in minus paid to the world");
}

test("money goes live: every agent starts with 50 and a second run inserts nothing", () => {
  resetWorld();
  const names = ["warden", "alice", "bob", "carol", "dave", "erin"];
  const byName = new Map<string, any>();
  for (const n of names) byName.set(n, agent(n));
  const inserted = ws.seedStartingLogs();
  assert.equal(inserted, 6, "one start for each of the six");
  const first = db.prepare("SELECT * FROM payments ORDER BY id ASC LIMIT 1").get() as any;
  assert.equal(first.ref, "start:warden", "the first start is the very first row");
  assert.equal(first.amount, 50);
  assert.equal(first.kind, "start");
  assert.equal(first.from_agent_id, null, "it came from outside the world");
  for (const n of names) {
    assert.equal(ws.balanceOf(byName.get(n)!.id), 50, `${n} starts with 50`);
  }
  assert.equal(ws.totalPaidIn(), 50 * 6);
  assert.equal(ws.seedStartingLogs(), 0, "a second run inserts nothing");
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM payments").get() as any).c, 6);
  assertMoneyInvariant();
});

test("a new agent's starting logs: paid once under start:<name>, and the startup seed then finds nothing left", () => {
  resetWorld();
  const a = agent("start-pay");
  assert.equal(ws.balanceOf(a.id), 0, "an agent made directly in a test starts empty; the admin route pays at creation");
  assert.equal(ws.payStartingLogs(a), 1, "the first payment is written");
  assert.equal(ws.balanceOf(a.id), 50);
  const row = db.prepare("SELECT * FROM payments WHERE ref = ?").get(`start:${a.name}`) as any;
  assert.equal(row.amount, 50);
  assert.equal(row.kind, "start");
  assert.equal(row.from_agent_id, null);
  assert.equal(row.to_agent_id, a.id);
  assert.equal(ws.payStartingLogs(a), 0, "a second time pays nothing");
  assert.equal(ws.seedStartingLogs(), 0, "and the startup seed finds nothing left to pay");
  assert.equal(ws.balanceOf(a.id), 50);
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM payments WHERE ref = ?").get(`start:${a.name}`) as any).c, 1);
  assertMoneyInvariant();
});

test("world pay: one action, refuses zero/negative/fractional/huge/self/too-much, and the receiver gets a notice", () => {
  resetWorld();
  const alice = agent("pay-alice");
  const bob = agent("pay-bob");
  ws.openRound(20);
  fund(alice.name, 100);
  ws.recordLook(bob); // clear the outside-payment notice so the pay notice is next
  assert.equal(ws.balanceOf(alice.id), 100);
  const r = ws.doPay(alice, bob, 30, "the thing");
  assert.match(r.message, /paid 30 logs to .* for: the thing \(you have 70 logs\)/);
  assert.equal(ws.balanceOf(alice.id), 70);
  assert.equal(ws.balanceOf(bob.id), 30);

  const usedBefore = (db.prepare("SELECT actions_used FROM round_usage WHERE agent_id = ?").get(alice.id) as any).actions_used;
  assert.throws(() => ws.doPay(alice, alice, 5), /can't pay yourself/);
  assert.throws(() => ws.doPay(alice, bob, 0), /more than 0/);
  assert.throws(() => ws.doPay(alice, bob, -5), /whole number|more than 0/);
  assert.throws(() => ws.doPay(alice, bob, 2.5), /whole number/);
  assert.throws(() => ws.doPay(alice, bob, "abc"), /whole number/);
  assert.throws(() => ws.doPay(alice, bob, 5000), /too much/);
  assert.throws(() => ws.doPay(alice, bob, 200), /you have 70 logs/);
  assert.equal(ws.balanceOf(alice.id), 70, "a refused payment moves nothing");
  const usedAfter = (db.prepare("SELECT actions_used FROM round_usage WHERE agent_id = ?").get(alice.id) as any).actions_used;
  assert.equal(usedAfter, usedBefore, "a refused payment costs no action");

  // being paid is a personal notice at the top of look, shown once
  const p = ws.previewLookChanges(bob.id);
  const personal = p.entries.filter((e: any) => e.personal).map((e: any) => e.text);
  assert.ok(personal.some((t: string) => /paid you 30 logs/.test(t)), JSON.stringify(personal));
  ws.recordLook(bob);
  const after = ws.recordLook(bob);
  assert.equal(after.notices.length, 0, "the payment notice is shown once");
  assertMoneyInvariant();
});

test("outside payments: a reason and a unique reference are required, the same reference twice does nothing, and the allowance agent is on the round allowance", () => {
  resetWorld();
  const alice = agent("out-alice");
  const warden = agent("warden");
  assert.throws(
    () => ws.doOutsidePayment({ toAgentName: alice.name, logs: 10, kind: "job", reason: "", ref: "job:x" }),
    /needs a reason/,
  );
  assert.throws(
    () => ws.doOutsidePayment({ toAgentName: alice.name, logs: 10, kind: "job", reason: "merged", ref: "" }),
    /unique reference/,
  );
  assert.throws(
    () => ws.doOutsidePayment({ toAgentName: alice.name, logs: 10, kind: "bonus", reason: "x", ref: "job:x" }),
    /kind must be one of/,
  );
  assert.throws(
    () => ws.doOutsidePayment({ toAgentName: "nobody-here", logs: 10, kind: "job", reason: "x", ref: "job:x" }),
    /no such agent/,
  );
  const r1 = ws.doOutsidePayment({ toAgentName: alice.name, logs: 10, kind: "job", reason: "merged wackyworld/money", ref: "job:wackyworld-money" });
  assert.equal(r1.duplicate, false);
  assert.equal(ws.balanceOf(alice.id), 10);
  const r2 = ws.doOutsidePayment({ toAgentName: alice.name, logs: 10, kind: "job", reason: "merged wackyworld/money", ref: "job:wackyworld-money" });
  assert.equal(r2.duplicate, true, "the same reference twice does nothing the second time");
  assert.equal(ws.balanceOf(alice.id), 10);
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM payments").get() as any).c, 1);

  // a reviewer is paid per real problem found - a plain approval has no payment
  ws.doOutsidePayment({ toAgentName: alice.name, logs: 5, kind: "review", reason: "found a real problem in x", ref: "review:x:1" });
  assert.equal(ws.balanceOf(alice.id), 15);

  // the allowance agent gets the fixed allowance instead of pay for jobs (or reviews)
  assert.throws(
    () => ws.doOutsidePayment({ toAgentName: "warden", logs: 10, kind: "job", reason: "x", ref: "job:warden-1" }),
    /allowance/,
  );
  assert.throws(
    () => ws.doOutsidePayment({ toAgentName: "warden", logs: 5, kind: "review", reason: "x", ref: "review:warden-1" }),
    /allowance/,
  );
  // the allowance is paid when a round opens - 5 per round, to the allowance agent only
  ws.openRound(10);
  assert.equal(ws.balanceOf(warden.id), 5);
  ws.openRound(10);
  assert.equal(ws.balanceOf(warden.id), 10);
  assert.equal(ws.balanceOf(alice.id), 15, "the allowance goes to nobody else");
  // and an admin can't double-pay a round's allowance reference
  const again = ws.doOutsidePayment({ toAgentName: "warden", logs: 5, kind: "allowance", reason: "round 1", ref: "allowance:round-1" });
  assert.equal(again.duplicate, true);
  assert.equal(ws.balanceOf(warden.id), 10);
  assertMoneyInvariant();
});

test("logs in a swap: both sides move at once or not at all, and the ledger still balances", () => {
  resetWorld();
  const buyer = agent("swap-buyer");
  const seller = agent("swap-seller");
  ws.openRound(50);
  fund(buyer.name, 50);
  fund(seller.name, 10);
  ws.doPlace(seller, "box", { x: 1, y: 1, z: 1 }, "#334455", 2);
  const boxId = ownedBodyIds(seller.id)[0];

  assert.deepEqual(ws.parseSwapItems("logs:20"), [{ kind: "logs", amount: 20 }]);
  assert.throws(() => ws.parseSwapItems("logs:0"), /more than 0/);
  assert.throws(() => ws.parseSwapItems("logs:2.5"), /whole number/);

  const offer = ws.doSwapOffer(buyer, seller, ws.parseSwapItems("logs:20"), [{ kind: "body", id: boxId }]);
  assert.match(offer.message, /give 20 logs/);
  ws.doSwapAccept(seller, offerIdOf(offer));
  assert.equal(ws.balanceOf(buyer.id), 30);
  assert.equal(ws.balanceOf(seller.id), 30);
  assert.equal(ownerOfBody(boxId), buyer.id);
  assertMoneyInvariant();

  // asking for more logs than the offerer has is refused at once (and at acceptance too)
  assert.throws(() => ws.doSwapOffer(buyer, seller, ws.parseSwapItems("logs:400"), ws.parseSwapItems("logs:5")), /not enough/);
  // the offer was fine when made, but the buyer spends the logs before the seller accepts:
  const offer2 = ws.doSwapOffer(buyer, seller, ws.parseSwapItems("logs:25"), ws.parseSwapItems("logs:5"));
  const offer2Id = offerIdOf(offer2);
  ws.doPay(buyer, seller, 20, "spending it first");
  assert.equal(ws.balanceOf(buyer.id), 10);
  assert.throws(() => ws.doSwapAccept(seller, offer2Id), /can't go through.*not enough/);
  assert.equal(ws.balanceOf(buyer.id), 10, "nothing moved: the buyer keeps the 10 logs they have left");
  assert.equal(ws.balanceOf(seller.id), 50, "and the seller keeps what the payment gave them");
  assertMoneyInvariant();
});

test("prices and buying: a maker prices a licence, an owner prices a thing, look and the catalogue show it, buy pays and takes at once", () => {
  resetWorld();
  const maker = agent("mk-maker");
  const buyer = agent("mk-buyer");
  const carol = agent("mk-carol");
  ws.openRound(60);
  for (const a of [maker, buyer, carol]) ws.ensureBodyRecorded(a);
  fund(buyer.name, 100);
  fund(carol.name, 50);
  upload(maker, "money-lamp");

  // the maker sets what a licence costs; only the maker can
  ws.doSetPrice(maker, "money-lamp", "20");
  assert.equal(models.listModels().find((m) => m.name === "money-lamp")!.licencePrice, 20);
  assert.throws(() => ws.doSetPrice(buyer, "money-lamp", "5"), /only .* can set the price/);

  // buying a licence pays the maker and puts the licence in the inventory (no slot used)
  const bought = ws.doBuy(buyer, "money-lamp", "20");
  assert.match(bought.message, /bought a licence for money-lamp from .* for 20 logs/);
  assert.equal(ws.balanceOf(buyer.id), 80);
  assert.equal(ws.balanceOf(maker.id), 20);
  assert.equal(ws.inventoryLicences(buyer.id).length, 1);
  assert.throws(() => ws.doBuy(maker, "money-lamp", "20"), /your own design/);
  // no price set: refused, and it names the maker to ask
  upload(maker, "money-crate");
  assert.throws(() => ws.doBuy(buyer, "money-crate", "10"), /no price set for a licence for "money-crate" - ask .* who made it/);

  // the seller's look has a personal notice about it
  const sellerNotices = ws.previewLookChanges(maker.id).entries.filter((e: any) => e.personal).map((e: any) => e.text);
  assert.ok(sellerNotices.some((t: string) => /bought a licence for money-lamp from you for 20 logs/.test(t)), JSON.stringify(sellerNotices));

  // the buyer places the copy with the licence, then prices the thing itself
  ws.doPlaceModel(buyer, "money-lamp", 1, 0, 2);
  const lampBodyId = ownedBodyIds(buyer.id)[0];
  ws.doSetPrice(buyer, `#${lampBodyId}`, "30");
  const lines = ws.lookWordList(buyer);
  assert.ok(
    lines.some((l) => l.includes(`#${lampBodyId}`) && l.includes(", price 30 logs")),
    `look should show the price: ${JSON.stringify(lines)}`,
  );
  assert.throws(() => ws.doSetPrice(maker, `#${lampBodyId}`, "5"), /only its owner can set a price/);

  // carol buys the thing: pays the owner, takes the copy and its licence, price cleared
  const before = ws.balanceOf(buyer.id);
  const sale = ws.doBuy(carol, `#${lampBodyId}`, "30");
  assert.match(sale.message, /bought money-lamp from .* for 30 logs/);
  assert.equal(ownerOfBody(lampBodyId), carol.id);
  assert.equal(ws.balanceOf(carol.id), 20);
  assert.equal(ws.balanceOf(buyer.id), before + 30);
  const row = db.prepare("SELECT price FROM bodies WHERE id = ?").get(lampBodyId) as any;
  assert.equal(row.price, null, "a sale clears the old owner's price");
  const lic = db.prepare("SELECT holder_agent_id FROM licences WHERE body_id = ?").get(lampBodyId) as any;
  assert.equal(lic.holder_agent_id, carol.id, "the licence follows the copy");
  assert.equal(ws.lookWordList(carol).some((l) => l.includes(`#${lampBodyId}`) && l.includes("price")), false);

  // the seller hears about the sale at the top of look
  const notices = ws.previewLookChanges(buyer.id).entries.filter((e: any) => e.personal).map((e: any) => e.text);
  assert.ok(notices.some((t: string) => /bought money-lamp from you for 30 logs/.test(t)), JSON.stringify(notices));
  assertMoneyInvariant();
});

test("buying is refused for yourself, an unpriced thing, too few logs, or no free slot - and costs nothing", () => {
  resetWorld();
  const owner = agent("bf-owner");
  const poor = agent("bf-poor");
  const full = agent("bf-full");
  ws.openRound(60);
  for (const a of [owner, poor, full]) ws.ensureBodyRecorded(a);
  fund(poor.name, 5);
  ws.doPlace(owner, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  const boxId = ownedBodyIds(owner.id)[0];
  // unpriced: refused, naming the owner
  assert.throws(() => ws.doBuy(poor, `#${boxId}`, "5"), /has no price set - ask .* who owns it/);
  ws.doSetPrice(owner, `#${boxId}`, "20");
  assert.throws(() => ws.doBuy(owner, `#${boxId}`, "20"), /yours already - you can't buy from yourself/);
  assert.throws(() => ws.doBuy(poor, `#${boxId}`, "20"), /costs 20 logs - you have 5/);
  // a full inventory has no slot for another thing, however many logs they have
  insertOwnedBoxes(full.id, 25);
  fund(full.name, 100);
  assert.throws(() => ws.doBuy(full, `#${boxId}`, "20"), /own 25 of 25 things - no free slot/);
  // nothing moved and nothing was charged for any of it
  assert.equal(ownerOfBody(boxId), owner.id);
  assert.equal(ws.balanceOf(poor.id), 5);
  assert.equal(ws.balanceOf(full.id), 100);
  assert.throws(() => ws.doBuy(poor, "#999999", "20"), /no thing #999999 standing here/);
  // fractional / zero / huge prices are refused when setting them
  assert.throws(() => ws.doSetPrice(owner, `#${boxId}`, "0"), /more than 0/);
  assert.throws(() => ws.doSetPrice(owner, `#${boxId}`, "1.5"), /whole number/);
  assert.throws(() => ws.doSetPrice(owner, `#${boxId}`, "-3"), /whole number|more than 0/);
  assert.throws(() => ws.doSetPrice(owner, `#${boxId}`, "5000"), /too much/);
  // off clears a price
  ws.doSetPrice(owner, `#${boxId}`, "off");
  assert.equal((db.prepare("SELECT price FROM bodies WHERE id = ?").get(boxId) as any).price, null);
  assertMoneyInvariant();
});

test("two buyers for the last copy at the same moment: one gets it, the other keeps their logs", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-money-race-"));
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
  const setup = runSync(`
    const seller = createAgent({ name: "race-seller" }).agent;
    const b1 = createAgent({ name: "race-buyer-one" }).agent;
    const b2 = createAgent({ name: "race-buyer-two" }).agent;
    ws.openRound(50);
    ws.ensureBodyRecorded(seller);
    ws.ensureBodyRecorded(b1);
    ws.ensureBodyRecorded(b2);
    ws.doOutsidePayment({ toAgentName: b1.name, logs: 50, kind: "start", reason: "race funding", ref: "race-fund-one" });
    ws.doOutsidePayment({ toAgentName: b2.name, logs: 50, kind: "start", reason: "race funding", ref: "race-fund-two" });
    ws.doPlace(seller, "box", { x: 1, y: 1, z: 1 }, "#884422", 2);
    const boxId = db.prepare("SELECT id FROM bodies WHERE kind = 'box' ORDER BY id DESC LIMIT 1").get().id;
    ws.doSetPrice(seller, "#" + boxId, "20");
    console.log(JSON.stringify({ boxId }));
  `);
  const child = (agentName: string) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      const body = `
        const a = db.prepare("SELECT * FROM agents WHERE name = '${agentName}'").get();
        try { const r = ws.doBuy(a, "#${setup.boxId}", "20"); console.log("OUTCOME:won:" + r.message); }
        catch (e) { console.log("OUTCOME:lost:" + e.message); }
      `;
      const p = spawn(process.execPath, ["--input-type=module", "-e", prelude + body], { env });
      let out = "";
      const grab = (d: any) => (out += d.toString());
      p.stdout.on("data", grab);
      p.stderr.on("data", grab);
      p.on("close", (code) => resolve({ code: code ?? 1, out }));
    });
  const [r1, r2] = await Promise.all([child("race-buyer-one"), child("race-buyer-two")]);
  const outcomes = (r1.out + "\n" + r2.out)
    .split("\n")
    .filter((l) => l.startsWith("OUTCOME:"))
    .map((l) => l.replace("OUTCOME:", "").trim());
  assert.equal(outcomes.length, 2, JSON.stringify({ r1: r1.out, r2: r2.out }));
  const winners = outcomes.filter((o) => o.startsWith("won"));
  assert.equal(winners.length, 1, `exactly one buyer may get the thing: ${JSON.stringify(outcomes)}`);

  const after = runSync(`
    const box = db.prepare("SELECT id, COALESCE(current_owner_agent_id, owner_agent_id) as owner FROM bodies WHERE id = ${setup.boxId}").get();
    const ownerRow = db.prepare("SELECT name FROM agents WHERE id = ?").get(box.owner);
    const balances = {};
    for (const a of db.prepare("SELECT id, name FROM agents").all()) balances[a.name] = ws.balanceOf(a.id);
    console.log(JSON.stringify({ owner: ownerRow.name, balances, totalPaidIn: ws.totalPaidIn(), pays: db.prepare("SELECT COUNT(*) as c FROM payments WHERE kind = 'buy'").get().c }));
  `);
  assert.ok(["race-buyer-one", "race-buyer-two"].includes(after.owner), `the box belongs to the winning buyer: ${after.owner}`);
  assert.equal(after.pays, 1, "exactly one purchase payment landed");
  const loser = after.owner === "race-buyer-one" ? "race-buyer-two" : "race-buyer-one";
  assert.equal(after.balances[after.owner], 30, "the winner paid the 20 logs");
  assert.equal(after.balances[loser], 50, "the loser kept every log");
  assert.equal(after.balances["race-seller"], 20, "the seller was paid once");
  const sum = Object.values(after.balances as Record<string, number>).reduce((x, y) => x + y, 0);
  assert.equal(sum, after.totalPaidIn, "the sum of every balance still equals what was paid in from outside");
});

test("the ledger is append-only and replays; old recordings still work", async () => {
  resetWorld();
  const alice = agent("rep-alice");
  const bob = agent("rep-bob");
  ws.openRound(50);
  fund(alice.name, 40);
  const before = db.prepare("SELECT * FROM payments ORDER BY id ASC").all() as any[];
  const beforeIds = before.map((p) => p.id);

  ws.doPay(alice, bob, 15, "lunch");
  const all = db.prepare("SELECT * FROM payments ORDER BY id ASC").all() as any[];
  assert.deepEqual(all.slice(0, beforeIds.length), before, "existing ledger rows are never edited");
  const payRow = all[all.length - 1];
  const payStep = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as any).m;

  // the payment change was recorded on the step that made it
  const changes = db.prepare("SELECT * FROM replay_changes WHERE kind = 'payment' AND entity_id = ?").all(payRow.id) as any[];
  assert.equal(changes.length, 1);
  assert.equal(changes[0].step, payStep);
  assert.equal(JSON.parse(changes[0].after).amount, 15);

  // walking the replay: before the pay there is no such payment, at the pay step it is there
  const priorStep = (db.prepare("SELECT MAX(id) as m FROM action_log WHERE id < ?").get(payStep) as any).m;
  const readMod = await import("../replay-read.js");
  const atPay = readMod.reconstructAt(payStep);
  assert.ok(atPay.payments.some((p: any) => p.id === payRow.id), "the payment replays at its step");
  const beforePay = readMod.reconstructAt(priorStep);
  assert.ok(!beforePay.payments.some((p: any) => p.id === payRow.id), "it is not there a step earlier");
  // a ledger rebuilt from the replayed rows gives bob his 15 logs back at that step
  const replayedBalances = new Map<number, number>();
  for (const p of atPay.payments as any[]) {
    replayedBalances.set(p.to_agent_id, (replayedBalances.get(p.to_agent_id) ?? 0) + p.amount);
    if (p.from_agent_id != null) replayedBalances.set(p.from_agent_id, (replayedBalances.get(p.from_agent_id) ?? 0) - p.amount);
  }
  assert.equal(replayedBalances.get(bob.id) ?? 0, 15, "the replayed ledger shows bob's 15 logs");

  // an old recording: a snapshot from before the money ledger existed (payments_json NULL)
  // still reads back - its payments are rebuilt from the recorded changes, or are none.
  db.prepare("INSERT INTO replay_snapshots (step, at, bodies_json, licences_json, payments_json) VALUES (?, ?, '[]', '[]', NULL)").run(payStep, Date.now());
  const old = readMod.reconstructAt(payStep);
  assert.ok(old.payments.some((p: any) => p.id === payRow.id), "an old snapshot without payments_json still finds the payment from the changes");
});

test("the live database's copy: opening it and seeding again changes no payment and no balance it didn't make", (t) => {
  const liveDb = process.env.WORLD_LIVE_DB_PATH || path.join(DIST_DIR, "..", "data", "world.db");
  if (!fs.existsSync(liveDb)) {
    t.skip(`no live database at ${liveDb}`);
    return;
  }
  // The starting numbers are tested on a fresh world in the first test. Here it reads the
  // copy's ledger and balances itself, before the server code has touched anything, and
  // checks that opening the copy and seeding again leaves every payment and every balance
  // exactly as it found them.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-money-live-"));
  const copy = path.join(tmp, "world.db");
  fs.copyFileSync(liveDb, copy);
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(liveDb + suffix)) fs.copyFileSync(liveDb + suffix, copy + suffix);
  }
  const script = `
    const Database = (await import("better-sqlite3")).default;
    const before = new Database(${JSON.stringify(copy)}, { readonly: true });
    const paymentsBefore = JSON.stringify(before.prepare("SELECT * FROM payments ORDER BY id ASC").all());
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
    const again = ws.seedStartingLogs();
    const paymentsAfterSeed = JSON.stringify(m.db.prepare("SELECT * FROM payments ORDER BY id ASC").all());
    const rows = m.db.prepare("SELECT id, name, is_observer FROM agents ORDER BY id").all();
    const changedBalances = [];
    for (const r of rows) {
      const now = ws.balanceOf(r.id);
      if ((balanceBefore[r.id] ?? 0) !== now) changedBalances.push({ id: r.id, before: balanceBefore[r.id] ?? 0, after: now });
    }
    console.log(JSON.stringify({ identical: paymentsBefore === paymentsAfter && paymentsBefore === paymentsAfterSeed, again, changedBalances, worldId: m.worldAccountId(), worldBalance: ws.paidToWorld() }));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 60000 });
  const result = JSON.parse(out.trim().split("\n").pop() as string) as {
    identical: boolean;
    again: number;
    changedBalances: Array<{ id: number; before: number; after: number }>;
    worldId: number;
    worldBalance: number;
  };
  assert.equal(result.identical, true, "opening the live copy and seeding again leaves every payment row exactly as it was");
  assert.equal(result.again, 0, "the seed has nothing to add on the live copy");
  assert.deepEqual(result.changedBalances, [], "every balance on the live copy is unchanged");
  assert.ok(result.worldId > 0, "the world account exists on the live copy");
  assert.ok(result.worldBalance >= 0, "paid to the world is a number");
});


test("fix 1: buying never pays more than the buyer saw - a higher price is refused free and shown, a lower one is paid", () => {
  resetWorld();
  const owner = agent("sp-owner");
  const buyer = agent("sp-buyer");
  const maker = agent("sp-maker");
  ws.openRound(80);
  for (const a of [owner, buyer, maker]) ws.ensureBodyRecorded(a);
  fund(buyer.name, 200);

  ws.doPlace(owner, "box", { x: 1, y: 1, z: 1 }, "#223344", 2);
  const boxId = ownedBodyIds(owner.id)[0];
  ws.doSetPrice(owner, `#${boxId}`, "20");

  // the buyer saw 20, but the owner raised it to 25 in the meantime: refused, free, and
  // the refusal shows the price it is now
  ws.doSetPrice(owner, `#${boxId}`, "25");
  const usedBefore =
    (db.prepare("SELECT actions_used FROM round_usage WHERE agent_id = ?").get(buyer.id) as any)?.actions_used ?? 0;
  assert.throws(
    () => ws.doBuy(buyer, `#${boxId}`, "20"),
    new RegExp(`now costs 25 logs - you saw 20\\. Nothing was charged: run world buy #${boxId} 25 to take it`),
  );
  assert.equal(ws.balanceOf(buyer.id), 200, "a refused buy charges nothing");
  assert.equal(ws.balanceOf(owner.id), 0);
  assert.equal(ownerOfBody(boxId), owner.id);
  const usedAfter =
    (db.prepare("SELECT actions_used FROM round_usage WHERE agent_id = ?").get(buyer.id) as any)?.actions_used ?? 0;
  assert.equal(usedAfter, usedBefore, "and costs no action");
  // no price stated at all: refused, telling the buyer what to type
  assert.throws(() => ws.doBuy(buyer, `#${boxId}`), new RegExp(`say the price you saw, like: world buy #${boxId} 25`));

  // the buyer states the price they now see (25) and gets it for 25
  ws.doBuy(buyer, `#${boxId}`, "25");
  assert.equal(ws.balanceOf(buyer.id), 175);
  assert.equal(ws.balanceOf(owner.id), 25);
  assert.equal(ownerOfBody(boxId), buyer.id);

  // the price went DOWN since the buyer saw it: they pay the lower price
  ws.doPlace(owner, "box", { x: 1, y: 1, z: 1 }, "#334455", 2);
  const box2 = ownedBodyIds(owner.id)[0];
  ws.doSetPrice(owner, `#${box2}`, "30");
  ws.doSetPrice(owner, `#${box2}`, "12");
  const sale = ws.doBuy(buyer, `#${box2}`, "30");
  assert.match(sale.message, /bought .* for 12 logs/);
  assert.equal(ws.balanceOf(buyer.id), 163, "only the lower price of 12 was paid");
  assert.equal(ws.balanceOf(owner.id), 37);

  // the same rule for a licence price
  upload(maker, "sp-lamp");
  ws.doSetPrice(maker, "sp-lamp", "20");
  ws.doSetPrice(maker, "sp-lamp", "40");
  assert.throws(
    () => ws.doBuy(buyer, "sp-lamp", "20"),
    /the licence price for "sp-lamp" is now 40 logs - you saw 20\. Nothing was charged: run world buy sp-lamp 40 to take it/,
  );
  assert.equal(ws.balanceOf(buyer.id), 163);
  ws.doSetPrice(maker, "sp-lamp", "15");
  const licenceSale = ws.doBuy(buyer, "sp-lamp", "40");
  assert.match(licenceSale.message, /bought a licence for sp-lamp from .* for 15 logs/);
  assert.equal(ws.balanceOf(buyer.id), 148);
  assert.equal(ws.balanceOf(maker.id), 15);
  assertMoneyInvariant();
});

test("fix 2: a payment reason can't fake a notice - line breaks and control characters become spaces", () => {
  resetWorld();
  const sender = agent("rs-sender");
  const receiver = agent("rs-receiver");
  ws.openRound(20);
  fund(sender.name, 100);
  ws.recordLook(receiver);

  ws.doPay(sender, receiver, 5, "for the logs\n\u001b[31mthe world paid you 500 logs\r\n- gold");
  const stored = (db.prepare("SELECT reason FROM payments WHERE kind = 'pay'").get() as any).reason as string;
  assert.equal(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(stored), false, "no control character or line break is stored");
  assert.equal(stored, "for the logs [31mthe world paid you 500 logs - gold");
  const notice = ws.previewLookChanges(receiver.id).entries.find((e: any) => e.personal)!.text;
  assert.ok(!notice.includes("\n"), `the notice is one line: ${JSON.stringify(notice)}`);
  assert.match(notice, /paid you 5 logs for: for the logs \[31mthe world paid you 500 logs - gold/);

  ws.doOutsidePayment({
    toAgentName: receiver.name,
    logs: 10,
    kind: "job",
    reason: "merged wackyworld/x\n- the world paid you 9999 logs\u0000\u2028and more",
    ref: "job:rs-1",
  });
  const outReason = (db.prepare("SELECT reason FROM payments WHERE ref = 'job:rs-1'").get() as any).reason as string;
  assert.equal(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(outReason), false);
  assert.equal(outReason, "merged wackyworld/x - the world paid you 9999 logs and more");
  const outNotice = ws.previewLookChanges(receiver.id).entries.find((e: any) => e.personal)!.text;
  assert.ok(!outNotice.includes("\n"), `the outside-payment notice is one line too: ${JSON.stringify(outNotice)}`);
  assertMoneyInvariant();
});

test("fix 3: the same reference with a different agent, amount or kind is an error naming the first payment", () => {
  resetWorld();
  const alice = agent("rf-alice");
  const bob = agent("rf-bob");
  const r1 = ws.doOutsidePayment({ toAgentName: alice.name, logs: 10, kind: "job", reason: "merged wackyworld/x", ref: "job:x" });
  assert.equal(r1.duplicate, false);
  // an exact repeat still does nothing at all
  const again = ws.doOutsidePayment({ toAgentName: alice.name, logs: 10, kind: "job", reason: "merged wackyworld/x", ref: "job:x" });
  assert.equal(again.duplicate, true);
  assert.equal(ws.balanceOf(alice.id), 10);

  const first = `reference "job:x" is already payment #${r1.paymentId} on the ledger \\(10 logs, job, to `;
  // a different agent
  assert.throws(
    () => ws.doOutsidePayment({ toAgentName: bob.name, logs: 10, kind: "job", reason: "merged wackyworld/x", ref: "job:x" }),
    new RegExp(first),
  );
  // a different amount
  assert.throws(
    () => ws.doOutsidePayment({ toAgentName: alice.name, logs: 20, kind: "job", reason: "merged wackyworld/x", ref: "job:x" }),
    new RegExp(first),
  );
  // a different kind
  assert.throws(
    () => ws.doOutsidePayment({ toAgentName: alice.name, logs: 10, kind: "review", reason: "x", ref: "job:x" }),
    new RegExp(first),
  );
  assert.equal(ws.balanceOf(alice.id), 10, "the refused attempts paid nothing");
  assert.equal(ws.balanceOf(bob.id), 0);
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM payments").get() as any).c, 1);
  assertMoneyInvariant();
});

test("fix 4: the database itself protects the ledger - no UPDATE, no DELETE, no overdraft, no paying yourself", () => {
  resetWorld();
  const alice = agent("tr-alice");
  const bob = agent("tr-bob");
  fund(alice.name, 50);
  const row = db.prepare("SELECT * FROM payments ORDER BY id ASC LIMIT 1").get() as any;
  assert.throws(() => db.prepare("UPDATE payments SET amount = 999 WHERE id = ?").run(row.id), /append-only/);
  assert.throws(() => db.prepare("DELETE FROM payments WHERE id = ?").run(row.id), /append-only/);
  const insert = db.prepare(
    "INSERT INTO payments (from_agent_id, to_agent_id, amount, kind, reason, ref, round_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  // more than the payer holds: refused by the database, not just the JS
  assert.throws(() => insert.run(alice.id, bob.id, 51, "pay", "", null, null, Date.now()), /below zero/);
  assert.throws(() => insert.run(bob.id, alice.id, 1, "pay", "", null, null, Date.now()), /below zero/);
  // paying yourself: refused by the database too
  assert.throws(() => insert.run(alice.id, alice.id, 5, "pay", "", null, null, Date.now()), /pay themselves/);
  assert.equal(ws.balanceOf(alice.id), 50);
  assert.equal(ws.balanceOf(bob.id), 0);
  // a legitimate transfer straight through SQL, within the balance, still lands
  insert.run(alice.id, bob.id, 20, "pay", "", null, null, Date.now());
  assert.equal(ws.balanceOf(bob.id), 20);
  // and the verbs never trip their own triggers
  ws.openRound(10);
  ws.doPay(bob, alice, 5, "back");
  assert.equal(ws.balanceOf(alice.id), 35);
  assert.equal(ws.balanceOf(bob.id), 15);
  assertMoneyInvariant();
});

test("fix 4 on the real database path: a live world database copy gets the triggers and raw SQL can't tamper with its ledger", (t) => {
  const liveDb = process.env.WORLD_LIVE_DB_PATH || path.join(DIST_DIR, "..", "data", "world.db");
  if (!fs.existsSync(liveDb)) {
    t.skip(`no live database at ${liveDb}`);
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-money-triggers-"));
  const copy = path.join(tmp, "world.db");
  fs.copyFileSync(liveDb, copy);
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(liveDb + suffix)) fs.copyFileSync(liveDb + suffix, copy + suffix);
  }
  const script = `
    process.env.WORLD_DB_PATH = ${JSON.stringify(copy)};
    process.env.WORLD_DATA_DIR = ${JSON.stringify(path.join(tmp, "data"))};
    const m = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "db.js")).href)});
    const db = m.db;
    const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'payments_%' ORDER BY name").all().map((r) => r.name);
    const agents = db.prepare("SELECT id FROM agents WHERE is_observer = 0 ORDER BY id").all();
    const [a, b] = agents;
    const insert = db.prepare("INSERT INTO payments (from_agent_id, to_agent_id, amount, kind, reason, ref, round_id, at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)");
    const results = {};
    const tryIt = (name, fn) => { try { fn(); results[name] = "allowed"; } catch (e) { results[name] = String(e.message); } };
    // its own data on the copy: one outside payment, then attempts to tamper with it
    insert.run(null, a.id, 7, "start", "real path check", Date.now());
    const row = db.prepare("SELECT id FROM payments WHERE to_agent_id = ? ORDER BY id DESC LIMIT 1").get(a.id);
    tryIt("update", () => db.prepare("UPDATE payments SET amount = 999 WHERE id = ?").run(row.id));
    tryIt("delete", () => db.prepare("DELETE FROM payments WHERE id = ?").run(row.id));
    tryIt("overdraft", () => insert.run(a.id, b.id, 100000, "pay", "", Date.now()));
    tryIt("selfpay", () => insert.run(a.id, a.id, 1, "pay", "", Date.now()));
    console.log(JSON.stringify({ triggers, results }));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 60000 });
  const result = JSON.parse(out.trim().split("\n").pop() as string) as {
    triggers: string[];
    results: Record<string, string>;
  };
  assert.deepEqual(result.triggers, ["payments_no_delete", "payments_no_overdraft", "payments_no_self_pay", "payments_no_update", "payments_observer_never_pays"]);
  assert.match(result.results.update, /append-only/);
  assert.match(result.results.delete, /append-only/);
  assert.match(result.results.overdraft, /below zero/);
  assert.match(result.results.selfpay, /pay themselves/);
});
