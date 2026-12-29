import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync, spawn } from "node:child_process";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-test-"));
const { db, backfillLicences } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const read = await import("../replay-read.js");
const models = await import("../models.js");

await initPhysics();

const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(DIST_DIR, "..");

let nameSeq = 0;
function resetWorld() {
  for (const t of [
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
  ]) {
    db.prepare(`DELETE FROM ${t}`).run();
  }
}
function agentName(prefix: string): string {
  return `${prefix}-${++nameSeq}`;
}
function agent(prefix: string): any {
  return createAgent({ name: agentName(prefix) }).agent;
}
function actionsUsed(roundId: number, agentId: number): number {
  const r = db
    .prepare("SELECT actions_used FROM round_usage WHERE round_id = ? AND agent_id = ?")
    .get(roundId, agentId) as { actions_used: number } | undefined;
  return r?.actions_used ?? 0;
}
function lastStep(): number {
  return (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0;
}
function latestBodyIdFor(agentId: number): number {
  const r = db
    .prepare(
      "SELECT id FROM bodies WHERE kind = 'model' AND COALESCE(current_owner_agent_id, owner_agent_id) = ? ORDER BY id DESC LIMIT 1",
    )
    .get(agentId) as { id: number } | undefined;
  assert.ok(r, "expected a placed model body");
  return r!.id;
}
function licenceForBody(bodyId: number): any {
  return db.prepare("SELECT * FROM licences WHERE body_id = ?").get(bodyId);
}
function ownerOfBody(bodyId: number): number | null {
  const b = db.prepare("SELECT COALESCE(current_owner_agent_id, owner_agent_id) as o FROM bodies WHERE id = ?").get(bodyId) as any;
  return b?.o ?? null;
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
function validGlb(max: number[] = [1, 1, 1]) {
  return packGlb({
    asset: { version: "2.0" },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max }],
  });
}
function upload(maker: any, name: string) {
  return models.addModel(maker, name, validGlb());
}
/** A plain box owned by ownerId, right in front of `viewer` so it is in view. */
function insertBoxInView(viewer: any, ownerId: number, dist: number, color: string): number {
  const self = ws.agentBody(viewer.id)!;
  const t = Date.now();
  return Number(
    db
      .prepare(
        `INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, color, created_at, updated_at)
         VALUES ('box', ?, ?, 0.5, ?, 1, 1, 1, ?, ?, ?)`,
      )
      .run(ownerId, self.x + Math.sin(self.yaw) * dist, self.z + Math.cos(self.yaw) * dist, color, t, t).lastInsertRowid,
  );
}
/** Filler boxes for a full inventory, spread out so physics never shoves them. */
function insertFillerBoxes(ownerId: number, count: number): number[] {
  const ids: number[] = [];
  const t = Date.now();
  for (let i = 0; i < count; i++) {
    const x = -35 + (i % 8) * 2.2;
    const z = 15 + Math.floor(i / 8) * 2.2;
    ids.push(
      Number(
        db
          .prepare(
            `INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, color, created_at, updated_at)
             VALUES ('box', ?, ?, 0.5, ?, 1, 1, 1, '#123456', ?, ?)`,
          )
          .run(ownerId, x, z, t, t).lastInsertRowid,
      ),
    );
  }
  return ids;
}
/** The invariant the whole feature is about: every standing model copy has exactly one
 * licence bound to it and held by its current owner, and no licence points at a dead
 * body - nothing doubled, nothing lost. */
function assertLicenceInvariant(): void {
  const aliveModels = db
    .prepare(
      `SELECT b.id as id, b.owner_agent_id as owner, b.current_owner_agent_id as current_owner, mv.model_id as model_id
       FROM bodies b JOIN model_versions mv ON mv.id = b.model_version_id
       WHERE b.alive = 1 AND b.kind = 'model'`,
    )
    .all() as Array<{ id: number; owner: number | null; current_owner: number | null; model_id: number }>;
  for (const b of aliveModels) {
    const lic = db.prepare("SELECT * FROM licences WHERE body_id = ?").all(b.id) as any[];
    assert.equal(lic.length, 1, `body ${b.id} must have exactly one licence`);
    assert.equal(lic[0].holder_agent_id, b.current_owner ?? b.owner, "the licence is held by the thing's current owner");
    assert.equal(lic[0].model_id, b.model_id, "the licence is for the body's model");
  }
  const orphan = db
    .prepare(
      `SELECT l.id FROM licences l LEFT JOIN bodies b ON b.id = l.body_id
       WHERE l.body_id IS NOT NULL AND (b.id IS NULL OR b.alive != 1)`,
    )
    .all();
  assert.equal(orphan.length, 0, "no licence may point at a dead or missing body");
}
function offerIdOf(result: any): number {
  const m = /offer #(\d+)/.exec(result.message);
  assert.ok(m, result.message);
  return Number(m![1]);
}

test("placing someone else's design without a licence is refused, costs nothing, and names the maker to ask", () => {
  resetWorld();
  const maker = agent("lic-maker");
  const bob = agent("lic-bob");
  const roundId = ws.openRound(50);
  ws.ensureBodyRecorded(maker);
  ws.ensureBodyRecorded(bob);
  const model = upload(maker, "lic-test-wing").model;

  // No licence: refused, the maker is named, and nothing was charged or placed.
  assert.throws(
    () => ws.doPlaceModel(bob, "lic-test-wing", 1, 0, 2),
    (err: any) => err.message.includes("no licence for") && err.message.includes(maker.name),
  );
  assert.equal(actionsUsed(roundId, bob.id), 0, "the refused place cost nothing");
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM bodies WHERE kind = 'model'").get() as any).c, 0);

  // The maker issues one licence (one action), and now bob can place his copy.
  const issued = ws.doIssueLicence(maker, bob, "lic-test-wing");
  assert.ok(issued.message.includes(bob.name), issued.message);
  assert.equal(actionsUsed(roundId, maker.id), 1, "issuing a licence costs the maker one action");
  const inv = ws.inventoryLicences(bob.id, model.id);
  assert.equal(inv.length, 1);
  assert.equal(inv[0].body_id, null, "an inventory licence is not placed");

  const placed = ws.doPlaceModel(bob, "lic-test-wing", 1, 0, 2);
  assert.ok(placed.message.includes("placed lic-test-wing"), placed.message);
  const bodyId = latestBodyIdFor(bob.id);
  const lic = licenceForBody(bodyId);
  assert.ok(lic, "placing binds the licence to the new body");
  assert.equal(lic.id, inv[0].id, "it is the same licence, now standing in the world");
  assert.equal(lic.holder_agent_id, bob.id);
  assert.equal(ws.inventoryLicences(bob.id, model.id).length, 0, "no licence left in inventory");
  assertLicenceInvariant();

  // With the licence spent on a placed copy, a second copy needs another licence.
  assert.throws(() => ws.doPlaceModel(bob, "lic-test-wing", 1, 0, 2), /no licence for/);
  assert.equal(actionsUsed(roundId, bob.id), 1, "place cost one action; the second refusal nothing");
});

test("maker places own design freely; removing returns the licence; giving the thing gives its licence; holders can pass a licence on", () => {
  resetWorld();
  const maker = agent("lic-maker");
  const bob = agent("lic-bob");
  const carol = agent("lic-carol");
  const roundId = ws.openRound(100);
  ws.ensureBodyRecorded(maker);
  ws.ensureBodyRecorded(bob);
  ws.ensureBodyRecorded(carol);
  upload(maker, "lic-own");

  // Maker places their own design freely - no issuance needed; a licence row comes with it.
  ws.doPlaceModel(maker, "lic-own", 1, 0, 2);
  const firstBody = latestBodyIdFor(maker.id);
  const firstLic = licenceForBody(firstBody);
  assert.ok(firstLic);
  assert.equal(firstLic.holder_agent_id, maker.id);
  assertLicenceInvariant();

  // Removing puts the licence back in the maker's inventory - nothing is used up - and
  // placing again uses that same licence rather than making a new one.
  ws.doRemove(maker, { bodyId: firstBody });
  const inv = ws.inventoryLicences(maker.id);
  assert.equal(inv.length, 1);
  assert.equal(inv[0].id, firstLic.id);
  ws.doPlaceModel(maker, "lic-own", 1, 0, 2);
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM licences WHERE model_id = ?").get(firstLic.model_id) as any).c, 1);

  // Issue one to bob; bob places it; bob gives the placed thing to carol - the licence
  // goes with it, so carol is now the holder.
  ws.doIssueLicence(maker, bob, "lic-own");
  ws.doPlaceModel(bob, "lic-own", 1, 0, 2);
  const bobBody = latestBodyIdFor(bob.id);
  ws.doGive(bob, carol, { bodyId: bobBody });
  assert.equal(licenceForBody(bobBody).holder_agent_id, carol.id, "the licence follows the given thing");
  assert.equal(ws.inventoryLicences(bob.id).length, 0);
  assertLicenceInvariant();

  // Bob has no licence left, so he can't place another copy until he gets one again.
  assert.throws(() => ws.doPlaceModel(bob, "lic-own", 1, 0, 2), /no licence for/);

  // A licence can be given on by anyone who holds one, not only the maker: bob gets
  // another one and hands it (unplaced) to carol, who then places it.
  ws.doIssueLicence(maker, bob, "lic-own");
  assert.equal(ws.inventoryLicences(bob.id).length, 1);
  ws.doGiveLicence(bob, carol, "lic-own");
  assert.equal(ws.inventoryLicences(carol.id).length, 1, "a holder passes a licence on");
  assert.equal(ws.inventoryLicences(bob.id).length, 0);
  ws.doPlaceModel(carol, "lic-own", 1, 0, 2);
  assertLicenceInvariant();

  // Refusals, all free: issuer must be the maker, no licences to yourself, no giving
  // away a placed copy's licence without the thing, no giving a licence you don't have.
  const usedBefore = actionsUsed(roundId, carol.id);
  assert.throws(() => ws.doIssueLicence(carol, bob, "lic-own"), /only .* can issue licences/);
  assert.throws(() => ws.doIssueLicence(maker, maker, "lic-own"), /can't issue a licence to yourself/);
  assert.throws(() => ws.doGiveLicence(carol, bob, "lic-own"), /no unplaced licence/);
  assert.throws(() => ws.doGiveLicence(maker, maker, "lic-own"), /already hold it/);
  assert.equal(actionsUsed(roundId, carol.id), usedBefore, "refusals cost nothing");
  assertLicenceInvariant();
});

test("a full inventory of 25 placed things: placing is refused; inventory licences use no slot; removing one makes room again", () => {
  resetWorld();
  const maker = agent("lic-maker");
  const dave = agent("lic-dave");
  const roundId = ws.openRound(100);
  ws.ensureBodyRecorded(maker);
  ws.ensureBodyRecorded(dave);
  upload(maker, "lic-full");

  insertFillerBoxes(dave.id, 24);
  const inView = insertBoxInView(dave, dave.id, 2, "#445566");
  assert.equal(ws.ownedObjectCount(dave.id), 25);

  // At 25 things a licence doesn't help - the slot is what's full.
  ws.doIssueLicence(maker, dave, "lic-full");
  assert.equal(ws.inventoryLicences(dave.id).length, 1, "receiving a licence uses no slot");
  assert.equal(ws.ownedObjectCount(dave.id), 25);
  assert.throws(() => ws.doPlaceModel(dave, "lic-full", 1, 0, 3), /limit 25/);
  assert.throws(() => ws.doPlace(dave, "box", { x: 1, y: 1, z: 1 }, "#abcdef", 3), /limit 25/);
  assert.equal(ws.inventoryLicences(dave.id).length, 1, "the refused place did not spend the licence");
  assert.equal(actionsUsed(roundId, dave.id), 0, "both refusals cost nothing");

  // Removing one thing frees a slot; now the licence places and dave is back at 25.
  ws.doRemove(dave, { bodyId: inView });
  assert.equal(ws.ownedObjectCount(dave.id), 24);
  const placed = ws.doPlaceModel(dave, "lic-full", 1, 0, 3);
  assert.ok(placed.message.includes("You own 25 of 25 things."), placed.message);
  assert.equal(ws.ownedObjectCount(dave.id), 25);
  assert.equal(ws.inventoryLicences(dave.id).length, 0);
  assertLicenceInvariant();

  // Licences in inventory never count: give dave a few more - still 25 of 25.
  for (let i = 0; i < 3; i++) ws.doIssueLicence(maker, dave, "lic-full");
  assert.equal(ws.inventoryLicences(dave.id).length, 3);
  assert.equal(ws.ownedObjectCount(dave.id), 25);
  assert.ok(ws.slotsLine(dave.id).includes("You own 25 of 25 things."));
});

test("swaps: things and licences move both ways at once; empty sides, over-25 and stale swaps are refused; withdraw and lapse", () => {
  // ---- a swap of things, both sides moving in the same step, licences following ----
  resetWorld();
  const alice = agent("lic-alice");
  const bob = agent("lic-bob");
  const roundId = ws.openRound(100);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  upload(alice, "lic-a");
  upload(bob, "lic-b");
  ws.doPlaceModel(alice, "lic-a", 1, 0, 2);
  const aliceBody = latestBodyIdFor(alice.id);
  ws.doPlaceModel(bob, "lic-b", 1, 0, 2);
  const bobBody = latestBodyIdFor(bob.id);
  ws.doIssueLicence(bob, alice, "lic-b"); // bob issues alice an inventory licence for lic-b
  const aliceInvLic = ws.inventoryLicences(alice.id)[0];
  assert.ok(aliceInvLic, "alice holds an inventory licence for lic-b");

  // Empty side: refused, free.
  const usedBefore = actionsUsed(roundId, alice.id);
  assert.throws(() => ws.doSwapOffer(alice, bob, [], [{ kind: "licence", id: aliceInvLic.id }]), /empty-handed/);
  assert.throws(() => ws.doSwapOffer(alice, bob, [{ kind: "body", id: aliceBody }], []), /empty-handed/);
  assert.equal(actionsUsed(roundId, alice.id), usedBefore, "the refused offers cost nothing");

  const offer1 = ws.doSwapOffer(alice, bob, [{ kind: "body", id: aliceBody }], [{ kind: "body", id: bobBody }]);
  const offerId = offerIdOf(offer1);
  assert.equal(ownerOfBody(aliceBody), alice.id, "nothing moves until the other accepts");
  const accepted = ws.doSwapAccept(bob, offerId);
  assert.ok(accepted.message.includes("accepted swap"), accepted.message);
  assert.equal(ownerOfBody(aliceBody), bob.id);
  assert.equal(ownerOfBody(bobBody), alice.id);
  assert.equal(licenceForBody(aliceBody).holder_agent_id, bob.id);
  assert.equal(licenceForBody(bobBody).holder_agent_id, alice.id);
  assertLicenceInvariant();
  assert.throws(() => ws.doSwapAccept(bob, offerId), /already accepted/, "a swap can't be accepted twice");

  // A swap with a licence on one side and a thing on the other.
  ws.doIssueLicence(alice, bob, "lic-a");
  const bobInv = ws.inventoryLicences(bob.id, licenceForBody(aliceBody).model_id);
  assert.equal(bobInv.length, 1);
  const offerLic = ws.doSwapOffer(bob, alice, [{ kind: "licence", id: bobInv[0].id }], [{ kind: "body", id: bobBody }]);
  const licOfferId = offerIdOf(offerLic);
  ws.doSwapAccept(alice, licOfferId);
  assert.equal(ownerOfBody(bobBody), bob.id, "the thing moved to bob");
  assert.equal(licenceForBody(bobBody).holder_agent_id, bob.id);
  const aliceGained = ws.inventoryLicences(alice.id).filter((l) => l.id === bobInv[0].id);
  assert.equal(aliceGained.length, 1, "the licence moved to alice's inventory, unplaced");
  assertLicenceInvariant();

  // ---- a swap that would put someone over 25 things is refused ----
  resetWorld();
  const dave = agent("lic-dave");
  const erin = agent("lic-erin");
  ws.openRound(100);
  ws.ensureBodyRecorded(dave);
  ws.ensureBodyRecorded(erin);
  upload(dave, "lic-over");
  ws.doPlaceModel(dave, "lic-over", 1, 0, 2);
  const d1 = latestBodyIdFor(dave.id);
  ws.doPlaceModel(dave, "lic-over", 1, 0, 3);
  const d2 = latestBodyIdFor(dave.id);
  const fillers = insertFillerBoxes(erin.id, 25);
  assert.equal(ws.ownedObjectCount(erin.id), 25);
  assert.throws(
    () => ws.doSwapOffer(dave, erin, [{ kind: "body", id: d1 }, { kind: "body", id: d2 }], [{ kind: "body", id: fillers[0] }]),
    /over the limit/,
    "25 - 1 + 2 = 26 things would be too many",
  );

});

test("a swap whose other side has moved on is refused whole, and withdrawal and lapse close offers", () => {
  resetWorld();
  const alice = agent("lic-alice");
  const bob = agent("lic-bob");
  const carol = agent("lic-carol");
  ws.openRound(100);
  for (const a of [alice, bob, carol]) ws.ensureBodyRecorded(a);
  upload(alice, "lic-x");
  ws.doPlaceModel(alice, "lic-x", 1, 0, 2);
  const bodyX = latestBodyIdFor(alice.id);
  const carolBox = insertBoxInView(carol, carol.id, 2, "#aa5500");

  // Alice offers bodyX to bob for bob's box; before bob accepts, alice swaps bodyX away
  // to carol (for carol's box). Bob's accept must then be refused whole.
  const bobBox = insertBoxInView(bob, bob.id, 2, "#00aa55");
  const offerToBob = ws.doSwapOffer(alice, bob, [{ kind: "body", id: bodyX }], [{ kind: "body", id: bobBox }]);
  const offerToBobId = offerIdOf(offerToBob);
  const offerToCarol = ws.doSwapOffer(alice, carol, [{ kind: "body", id: bodyX }], [{ kind: "body", id: carolBox }]);
  ws.doSwapAccept(carol, offerIdOf(offerToCarol));
  assert.equal(ownerOfBody(bodyX), carol.id);
  assert.throws(() => ws.doSwapAccept(bob, offerToBobId), /can't go through/);
  assert.equal(ownerOfBody(bobBox), bob.id, "bob keeps his box - the refused swap moved nothing");
  assert.equal(ownerOfBody(bodyX), carol.id);
  assertLicenceInvariant();

  // Withdraw: the offerer takes an offer back and then it can't be accepted.
  const offer3 = ws.doSwapOffer(carol, bob, [{ kind: "body", id: bodyX }], [{ kind: "body", id: bobBox }]);
  const offer3Id = offerIdOf(offer3);
  ws.doSwapWithdraw(carol, offer3Id);
  assert.throws(() => ws.doSwapAccept(bob, offer3Id), /already withdrawn/);

  // Lapse after two rounds: an offer from two rounds back can't be accepted.
  const offer4 = ws.doSwapOffer(carol, bob, [{ kind: "body", id: bodyX }], [{ kind: "body", id: bobBox }]);
  const offer4Id = offerIdOf(offer4);
  ws.openRound(10);
  ws.openRound(10);
  assert.throws(() => ws.doSwapAccept(bob, offer4Id), /lapsed/);
  assertLicenceInvariant();
});

test("two agents acting at the same moment: only one side of a race lands, and no swap is ever half-done", async () => {
  resetWorld();
  const alice = agent("lic-alice");
  const bob = agent("lic-bob");
  ws.openRound(100);
  ws.ensureBodyRecorded(alice);
  ws.ensureBodyRecorded(bob);
  upload(alice, "lic-race");
  ws.doPlaceModel(alice, "lic-race", 1, 0, 2);
  const aliceBody = latestBodyIdFor(alice.id);
  ws.doIssueLicence(alice, bob, "lic-race");
  ws.doPlaceModel(bob, "lic-race", 1, 0, 2);
  const bobBody = latestBodyIdFor(bob.id);

  // In-sequence: whichever of accept / withdraw lands first wins and the other is refused.
  const o1 = ws.doSwapOffer(alice, bob, [{ kind: "body", id: aliceBody }], [{ kind: "body", id: bobBody }]);
  const o1Id = offerIdOf(o1);
  ws.doSwapAccept(bob, o1Id);
  assert.throws(() => ws.doSwapWithdraw(alice, o1Id), /already accepted/);
  assert.equal(ownerOfBody(aliceBody), bob.id);
  assertLicenceInvariant();

  // After the swap above alice owns bobBody and bob owns aliceBody; offer it back and
  // withdraw - the accept is refused.
  const o2 = ws.doSwapOffer(alice, bob, [{ kind: "body", id: bobBody }], [{ kind: "body", id: aliceBody }]);
  const o2Id = offerIdOf(o2);
  ws.doSwapWithdraw(alice, o2Id);
  assert.throws(() => ws.doSwapAccept(bob, o2Id), /already withdrawn/);
  assertLicenceInvariant();

  // A real same-moment race: two processes on the same database file, one accepting and
  // one withdrawing the same offer. Exactly one must win, and the world must be whole.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-race-"));
  const dbPath = path.join(tmp, "world.db");
  const env = { ...process.env, WORLD_DB_PATH: dbPath, WORLD_DATA_DIR: path.join(tmp, "data") };
  const dbUrl = pathToFileURL(path.join(DIST_DIR, "db.js")).href;
  const prelude = `
      const { db } = await import(${JSON.stringify(dbUrl)});
      const { createAgent } = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "auth.js")).href)});
      const { initPhysics } = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "physics.js")).href)});
      const models = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "models.js")).href)});
      const ws = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "world-state.js")).href)});
      await initPhysics();
      const packGlb = (json) => { const b = Buffer.from(JSON.stringify(json), "utf8"); const p = (4 - (b.length % 4)) % 4; const j = Buffer.concat([b, Buffer.alloc(p, 0x20)]); const h = Buffer.alloc(8); h.writeUInt32LE(j.length, 0); h.writeUInt32LE(0x4e4f534a, 4); const g = Buffer.alloc(12); g.writeUInt32LE(0x46546c67, 0); g.writeUInt32LE(2, 4); g.writeUInt32LE(12 + 8 + j.length, 8); return Buffer.concat([g, h, j]); };
      const glb = packGlb({ asset: { version: "2.0" }, meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }], accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }] });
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
    const a = createAgent({ name: "race-alice" }).agent;
    const b = createAgent({ name: "race-bob" }).agent;
    ws.openRound(50);
    ws.ensureBodyRecorded(a); ws.ensureBodyRecorded(b);
    models.addModel(a, "race-wing", glb);
    ws.doPlaceModel(a, "race-wing", 1, 0, 2);
    const ab = db.prepare("SELECT id FROM bodies WHERE kind = 'model' ORDER BY id DESC LIMIT 1").get().id;
    ws.doIssueLicence(a, b, "race-wing");
    ws.doPlaceModel(b, "race-wing", 1, 0, 2);
    const bb = db.prepare("SELECT id FROM bodies WHERE kind = 'model' ORDER BY id DESC LIMIT 1").get().id;
    const off = ws.doSwapOffer(a, b, [{ kind: "body", id: ab }], [{ kind: "body", id: bb }]);
    console.log(JSON.stringify({ offerId: Number(/offer #(\\d+)/.exec(off.message)[1]), ab, bb }));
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
  const acceptBody = `
    const b = db.prepare("SELECT * FROM agents WHERE name = 'race-bob'").get();
    try { ws.doSwapAccept(b, ${setup.offerId}); console.log("OUTCOME:accepted"); } catch (e) { console.log("OUTCOME:refused:" + e.message); }
  `;
  const withdrawBody = `
    const a = db.prepare("SELECT * FROM agents WHERE name = 'race-alice'").get();
    try { ws.doSwapWithdraw(a, ${setup.offerId}); console.log("OUTCOME:withdrawn"); } catch (e) { console.log("OUTCOME:refused:" + e.message); }
  `;
  const [r1, r2] = await Promise.all([child(acceptBody), child(withdrawBody)]);
  const outcomes = (r1.out + "\n" + r2.out)
    .split("\n")
    .filter((l) => l.startsWith("OUTCOME:"))
    .map((l) => l.replace("OUTCOME:", "").trim());
  assert.equal(outcomes.length, 2, JSON.stringify({ r1: r1.out, r2: r2.out }));
  const winners = outcomes.filter((o) => o === "accepted" || o === "withdrawn");
  assert.equal(winners.length, 1, `exactly one side of the race may win: ${JSON.stringify(outcomes)}`);

  // Whatever won, the world is consistent: either both copies swapped (with licences) or
  // neither did - never one side only.
  const after = runSync(`
    const rows = db.prepare("SELECT b.id, b.current_owner_agent_id as cur, l.holder_agent_id as lic, a.name as curName FROM bodies b LEFT JOIN licences l ON l.body_id = b.id LEFT JOIN agents a ON a.id = COALESCE(b.current_owner_agent_id, b.owner_agent_id) WHERE b.id IN (${setup.ab}, ${setup.bb})").all();
    const off = db.prepare("SELECT status FROM swap_offers WHERE id = ?").get(${setup.offerId});
    console.log(JSON.stringify({ rows, status: off.status }));
  `);
  assert.equal(after.rows.length, 2);
  for (const r of after.rows) assert.equal(r.lic, r.cur ?? r.lic, "licences still follow their bodies");
  const names = after.rows.map((r: any) => r.curName).sort();
  if (after.status === "accepted") {
    assert.deepEqual(names, ["race-alice", "race-bob"], "both sides moved: one copy each, swapped owners");
  } else {
    assert.equal(after.status, "withdrawn");
  }
  assert.ok(["accepted", "withdrawn"].includes(after.status));
});

test("licences and swaps are recorded and replay; old recordings still work", () => {
  resetWorld();
  const maker = agent("lic-maker");
  const bob = agent("lic-bob");
  ws.openRound(100);
  ws.ensureBodyRecorded(maker);
  ws.ensureBodyRecorded(bob);
  upload(maker, "lic-replay");

  ws.doPlaceModel(maker, "lic-replay", 1, 0, 2);
  const placeStep = lastStep();
  const bodyId = latestBodyIdFor(maker.id);
  ws.doIssueLicence(maker, bob, "lic-replay");
  const issueStep = lastStep();
  ws.doPlaceModel(bob, "lic-replay", 1, 0, 2);
  const bobPlaceStep = lastStep();
  const bobBody = latestBodyIdFor(bob.id);
  const offer = ws.doSwapOffer(bob, maker, [{ kind: "body", id: bobBody }], [{ kind: "body", id: bodyId }]);
  const offerId = offerIdOf(offer);
  ws.doSwapAccept(maker, offerId);
  const swapStep = lastStep();

  // Licence state is reconstructed step by step: made at the place step, transferred at
  // the issue step, bound to bob's body at his place step, moved along by the swap.
  const licAtPlace = read.reconstructAt(placeStep).licences.find((l: any) => l.body_id === bodyId) as any;
  assert.ok(licAtPlace, "the placed copy has its licence in the reconstruction");
  assert.equal(licAtPlace.holder_agent_id, maker.id);
  const atIssue = read.reconstructAt(issueStep).licences;
  assert.equal(atIssue.length, 2, "the issued licence shows in bob's inventory at the issue step");
  assert.ok(atIssue.some((l: any) => l.holder_agent_id === bob.id && l.body_id == null));
  const afterBobPlace = read.reconstructAt(bobPlaceStep).licences.find((l: any) => l.body_id === bobBody);
  assert.ok(afterBobPlace && afterBobPlace.holder_agent_id === bob.id, "bob's copy is bound to its licence");
  const afterSwap = read.reconstructAt(swapStep).licences.find((l: any) => l.body_id === bobBody);
  assert.ok(afterSwap, "the licence row is still there after the swap");
  assert.equal(afterSwap!.holder_agent_id, maker.id, "the swap moved the licence with the body");
  const marks = read.listSteps(swapStep, swapStep);
  assert.equal(marks[0].verb, "swap-accept");

  // Old recordings still work: a recording with no licence rows at all replays cleanly
  // (licences come back empty), and an old snapshot written before licences existed
  // (licences_json NULL) still reconstructs.
  resetWorld();
  const old = agent("lic-old");
  ws.openRound(10);
  ws.doTurn(old, 0);
  const snapStep = lastStep();
  const snapBodies = db.prepare("SELECT * FROM bodies").all();
  db.prepare("INSERT INTO replay_snapshots (step, at, bodies_json, licences_json) VALUES (?, 0, ?, NULL)").run(
    snapStep,
    JSON.stringify(snapBodies),
  );
  ws.doPlace(old, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  const oldStep = lastStep();
  const oldRecon = read.reconstructAt(oldStep);
  assert.deepEqual(oldRecon.licences, [], "an old recording replays with no licences");
  assert.ok(oldRecon.bodies.some((b: any) => b.kind === "box"), "and its bodies are all there");
});

test("retiring a model: maker's own copies go, others' copies and licences stay, no new licences, confirmation first", () => {
  resetWorld();
  const maker = agent("lic-maker");
  const bob = agent("lic-bob");
  const roundId = ws.openRound(100);
  ws.ensureBodyRecorded(maker);
  ws.ensureBodyRecorded(bob);
  upload(maker, "lic-retire");

  ws.doPlaceModel(maker, "lic-retire", 1, 0, 2);
  ws.doPlaceModel(maker, "lic-retire", 1, 0, 3);
  ws.doIssueLicence(maker, bob, "lic-retire");
  ws.doIssueLicence(maker, bob, "lic-retire");
  ws.doPlaceModel(bob, "lic-retire", 1, 0, 2);
  const bobBody = latestBodyIdFor(bob.id);
  assert.equal(ws.inventoryLicences(bob.id).length, 1, "bob keeps one unplaced licence");
  assertLicenceInvariant();

  // The free question first: says how many of the maker's things will go, changes nothing.
  const asked = ws.doRetireModel(maker, "lic-retire", false);
  assert.ok(/will remove 2 of your own placed things/.test(asked.message), asked.message);
  assert.equal(models.getModel("lic-retire")!.removed_at, null);
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM bodies WHERE alive = 1 AND kind = 'model'").get() as any).c, 3);
  assert.equal(actionsUsed(roundId, maker.id), 4, "the question costs nothing");
  assert.throws(() => ws.doRetireModel(bob, "lic-retire", true), /only .* can retire/);

  // Confirmed: one action, one recorded step; the maker's two copies come down, bob's
  // copy and bob's unplaced licence stay valid.
  const before = lastStep();
  const done = ws.doRetireModel(maker, "lic-retire", true);
  assert.ok(done.message.includes("retired lic-retire"), done.message);
  assert.equal(actionsUsed(roundId, maker.id), 5, "the confirmed retirement costs one action");
  assert.ok(models.getModel("lic-retire")!.removed_at != null);
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM bodies WHERE alive = 1 AND kind = 'model'").get() as any).c, 1);
  assert.equal((db.prepare("SELECT alive FROM bodies WHERE id = ?").get(bobBody) as any).alive, 1, "someone else's copy stays");
  assert.equal(licenceForBody(bobBody).holder_agent_id, bob.id);
  assert.equal(ws.inventoryLicences(bob.id).length, 1);
  assert.equal(ws.licencesHeldBy(maker.id).length, 0, "the maker's licences for it went with the copies");

  // No new licences can be issued, the maker can't place it again, but a holder can
  // still spend the licence they kept.
  assert.throws(() => ws.doIssueLicence(maker, bob, "lic-retire"), /retired/);
  assert.throws(() => ws.doPlaceModel(maker, "lic-retire", 1, 0, 2), /retired/);
  ws.doPlaceModel(bob, "lic-retire", 1, 0, 2);
  assert.equal(ws.inventoryLicences(bob.id).length, 0, "bob's unplaced licence placed fine");
  assertLicenceInvariant();
  const retireStep = (db.prepare("SELECT id FROM action_log WHERE verb = 'model-retire' ORDER BY id DESC LIMIT 1").get() as any).id;
  assert.ok(retireStep > before);
  assert.equal(read.reconstructAt(retireStep).bodies.filter((b: any) => b.kind === "model" && b.alive === 1).length, 1);

  // Give away, get back, retire: the thing goes (who owns it now is what decides).
  ws.openRound(100);
  upload(maker, "lic-roundtrip");
  ws.doPlaceModel(maker, "lic-roundtrip", 1, 0, 2);
  const rtBody = latestBodyIdFor(maker.id);
  ws.doGive(maker, bob, { bodyId: rtBody });
  // Bob stands where the maker stands so the thing is in his view to give it back.
  const mb2 = ws.agentBody(maker.id)!;
  db.prepare("UPDATE bodies SET x = ?, z = ?, yaw = ? WHERE agent_id = ?").run(mb2.x, mb2.z, mb2.yaw, bob.id);
  ws.doGive(bob, maker, { bodyId: rtBody });
  ws.doRetireModel(maker, "lic-roundtrip", true);
  assert.equal((db.prepare("SELECT alive FROM bodies WHERE id = ?").get(rtBody) as any).alive, 0, "it goes");
});

test("retire a model at the bottom of someone else's stack: only the maker's own things go", () => {
  resetWorld();
  const maker = agent("lic-maker");
  const bob = agent("lic-bob");
  ws.openRound(100);
  ws.ensureBodyRecorded(maker);
  ws.ensureBodyRecorded(bob);
  upload(maker, "lic-stack");

  ws.doPlaceModel(maker, "lic-stack", 1, 0, 2);
  const baseBody = latestBodyIdFor(maker.id);
  ws.doIssueLicence(maker, bob, "lic-stack");
  // Bob stands where the maker stands so his placement lands on the same spot (stacking).
  const mb = ws.agentBody(maker.id)!;
  db.prepare("UPDATE bodies SET x = ?, z = ?, yaw = ? WHERE agent_id = ?").run(mb.x, mb.z, mb.yaw, bob.id);
  ws.doPlaceModel(bob, "lic-stack", 1, 0, 2);
  const topBody = latestBodyIdFor(bob.id);
  const topBefore = db.prepare("SELECT * FROM bodies WHERE id = ?").get(topBody) as any;
  assert.ok(topBefore.y > (db.prepare("SELECT y FROM bodies WHERE id = ?").get(baseBody) as any).y, "bob's copy sits on top");

  ws.doRetireModel(maker, "lic-stack", true);
  assert.equal((db.prepare("SELECT alive FROM bodies WHERE id = ?").get(baseBody) as any).alive, 0, "the maker's base copy goes");
  const topAfter = db.prepare("SELECT * FROM bodies WHERE id = ?").get(topBody) as any;
  assert.equal(topAfter.alive, 1, "someone else's copy on top stays");
  assert.equal(licenceForBody(topBody).holder_agent_id, bob.id);
  assert.ok(topAfter.y < topBefore.y, "whatever stood on the removed thing settled down");
  assertLicenceInvariant();
});

test("the live database's copy: after the migration every existing thing has exactly one licence and one owner", (t) => {
  const liveDb = process.env.WORLD_LIVE_DB_PATH || path.join(REPO_ROOT, "data", "world.db");
  if (!fs.existsSync(liveDb)) {
    t.skip(`no live database at ${liveDb}`);
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-live-"));
  const copy = path.join(tmp, "world.db");
  fs.copyFileSync(liveDb, copy);
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(liveDb + suffix)) fs.copyFileSync(liveDb + suffix, copy + suffix);
  }
  const dbUrl = pathToFileURL(path.join(DIST_DIR, "db.js")).href;
  const script = `
    process.env.WORLD_DB_PATH = ${JSON.stringify(copy)};
    process.env.WORLD_DATA_DIR = ${JSON.stringify(path.join(tmp, "data"))};
    const m = await import(${JSON.stringify(dbUrl)});
    const db = m.db;
    const aliveModels = db.prepare("SELECT b.id as id, b.owner_agent_id as owner, b.current_owner_agent_id as cur, mv.model_id as model_id FROM bodies b JOIN model_versions mv ON mv.id = b.model_version_id WHERE b.alive = 1 AND b.kind = 'model'").all();
    const licences = db.prepare("SELECT * FROM licences").all();
    const badPointers = db.prepare("SELECT l.id FROM licences l LEFT JOIN bodies b ON b.id = l.body_id WHERE l.body_id IS NOT NULL AND (b.id IS NULL OR b.alive != 1)").all();
    let mismatch = 0;
    for (const b of aliveModels) {
      const mine = licences.filter((l) => l.body_id === b.id);
      if (mine.length !== 1 || mine[0].holder_agent_id !== (b.cur ?? b.owner) || mine[0].model_id !== b.model_id) mismatch++;
    }
    const again = m.backfillLicences();
    console.log(JSON.stringify({ aliveModels: aliveModels.length, licences: licences.length, badPointers: badPointers.length, mismatch, again }));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 60000 });
  const result = JSON.parse(out.trim().split("\n").pop() as string) as {
    aliveModels: number;
    licences: number;
    badPointers: number;
    mismatch: number;
    again: number;
  };
  assert.ok(result.aliveModels > 0, "the live database has model copies in it");
  assert.equal(result.mismatch, 0, "every alive model body ends up with exactly one licence, held by its owner");
  assert.equal(result.badPointers, 0);
  assert.equal(result.again, 0, "the migration is idempotent - a second run inserts nothing");
  assert.ok(result.licences >= result.aliveModels, "at least one licence per standing copy");
});

test("a restart in the middle: an offer survives process death and can still be accepted, with licences intact", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-restart-"));
  const dbPath = path.join(tmp, "world.db");
  const dataDir = path.join(tmp, "data");
  const dbUrl = pathToFileURL(path.join(DIST_DIR, "db.js")).href;
  const env = { ...process.env, WORLD_DB_PATH: dbPath, WORLD_DATA_DIR: dataDir };
  const run = (body: string) => {
    const script = `
      const { db } = await import(${JSON.stringify(dbUrl)});
      const { createAgent } = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "auth.js")).href)});
      const { initPhysics } = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "physics.js")).href)});
      const models = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "models.js")).href)});
      const ws = await import(${JSON.stringify(pathToFileURL(path.join(DIST_DIR, "world-state.js")).href)});
      await initPhysics();
      const packGlb = (json) => { const b = Buffer.from(JSON.stringify(json), "utf8"); const p = (4 - (b.length % 4)) % 4; const j = Buffer.concat([b, Buffer.alloc(p, 0x20)]); const h = Buffer.alloc(8); h.writeUInt32LE(j.length, 0); h.writeUInt32LE(0x4e4f534a, 4); const g = Buffer.alloc(12); g.writeUInt32LE(0x46546c67, 0); g.writeUInt32LE(2, 4); g.writeUInt32LE(12 + 8 + j.length, 8); return Buffer.concat([g, h, j]); };
      const glb = packGlb({ asset: { version: "2.0" }, meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }], accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }] });
      ${body}
    `;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env, timeout: 60000 });
    return JSON.parse(out.trim().split("\n").pop() as string);
  };

  // Process 1: set the world up, place a copy, offer a swap - then the process dies.
  const s1 = run(`
    const a = createAgent({ name: "restart-alice" }).agent;
    const b = createAgent({ name: "restart-bob" }).agent;
    ws.openRound(50);
    ws.ensureBodyRecorded(a); ws.ensureBodyRecorded(b);
    models.addModel(a, "restart-wing", glb);
    ws.doPlaceModel(a, "restart-wing", 1, 0, 2);
    const bodyId = db.prepare("SELECT id FROM bodies WHERE kind = 'model' ORDER BY id DESC LIMIT 1").get().id;
    ws.doIssueLicence(a, b, "restart-wing");
    ws.doPlaceModel(b, "restart-wing", 1, 0, 2);
    const bobBody = db.prepare("SELECT id FROM bodies WHERE kind = 'model' ORDER BY id DESC LIMIT 1").get().id;
    const off = ws.doSwapOffer(a, b, [{ kind: "body", id: bodyId }], [{ kind: "body", id: bobBody }]);
    const offerId = Number(/offer #(\\d+)/.exec(off.message)[1]);
    console.log(JSON.stringify({ offerId, bodyId, bobBody }));
  `);

  // Process 2 (a fresh process, as after a restart): bob accepts the offer.
  const s2 = run(`
    const b = db.prepare("SELECT * FROM agents WHERE name = 'restart-bob'").get();
    ws.doSwapAccept(b, ${s1.offerId});
    console.log(JSON.stringify({ ok: true }));
  `);
  assert.equal(s2.ok, true);

  // Process 3: after the restart the swap is complete and the licences moved with the
  // bodies - one licence each, held by the new owners.
  const s3 = run(`
    const rows = db.prepare("SELECT b.id, b.current_owner_agent_id as cur, l.holder_agent_id as lic FROM bodies b LEFT JOIN licences l ON l.body_id = b.id WHERE b.id IN (?, ?)").all(${s1.bodyId}, ${s1.bobBody});
    console.log(JSON.stringify({ rows }));
  `);
  assert.equal(s3.rows.length, 2);
  for (const r of s3.rows) assert.equal(r.lic, r.cur, "after the restart every copy's licence is held by its owner");
  assert.notEqual(s3.rows[0].cur, s3.rows[1].cur, "the swap actually moved the copies");
});
