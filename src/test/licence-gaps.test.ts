import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-lic-gaps-"));
const { db } = await import("../db.js");
const { createAgent } = await import("../auth.js");
const { initPhysics } = await import("../physics.js");
const ws = await import("../world-state.js");
const models = await import("../models.js");

await initPhysics();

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
function agent(prefix: string): any {
  return createAgent({ name: `${prefix}-${++nameSeq}` }).agent;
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
function validGlb() {
  return packGlb({
    asset: { version: "2.0" },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    accessors: [{ count: 3, min: [0, 0, 0], max: [1, 1, 1] }],
  });
}
function upload(maker: any, name: string) {
  return models.addModel(maker, name, validGlb());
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
function aliveOf(bodyId: number): number {
  return (db.prepare("SELECT alive FROM bodies WHERE id = ?").get(bodyId) as any).alive;
}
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
function licenceCountForModel(name: string): number {
  const m = models.getModel(name);
  if (!m) return 0;
  return (db.prepare("SELECT COUNT(*) as c FROM licences WHERE model_id = ?").get(m.id) as any).c;
}
function offerIdOf(result: any): number {
  const m = /offer #(\d+)/.exec(result.message);
  assert.ok(m, result.message);
  return Number(m![1]);
}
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
    assert.equal(lic[0].holder_agent_id, b.current_owner ?? b.owner, "the licence is held by its current owner");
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

test("licence and swap notices are personal top-of-look notices, shown once each", () => {
  resetWorld();
  const maker = agent("gap-maker");
  const trader = agent("gap-trader");
  const bystander = agent("gap-bystander");
  ws.openRound(100);
  for (const a of [maker, trader, bystander]) ws.ensureBodyRecorded(a);
  upload(maker, "gap-design");

  // A licence issued to you -> personal notice at the top of look.
  ws.doIssueLicence(maker, trader, "gap-design");
  const p1 = ws.previewLookChanges(trader.id);
  assert.equal(p1.entries[0].personal, true);
  assert.match(p1.entries[0].text, /issued you a licence for gap-design/);
  assert.equal(p1.noticeLogIds.length, 1);
  assert.ok(
    !p1.changesSinceYourLastAction.slice(p1.noticeLogIds.length).some((t) => t.includes("gap-design")),
    "the personal notice is not also in the general change list",
  );
  // It stays until it is really shown at the top, once.
  assert.equal(ws.previewLookChanges(trader.id).entries[0].personal, true);
  const shown1 = ws.recordLook(trader);
  assert.equal(shown1.noticeCount, 1);
  assert.match(shown1.notices[0], /issued you a licence for gap-design/);
  assert.equal(ws.recordLook(trader).notices.length, 0, "not shown at the top twice");
  // Someone else's licence issue is not a personal notice for the bystander.
  const bp = ws.previewLookChanges(bystander.id);
  assert.ok(bp.entries.every((e: any) => !e.personal), "no personal notice for someone else's licence");

  // A licence given to you (passed on by a holder).
  ws.doIssueLicence(maker, trader, "gap-design");
  ws.doGiveLicence(trader, bystander, "gap-design");
  ws.recordLook(trader); // acknowledge the second issue notice before the next check
  const p2 = ws.previewLookChanges(bystander.id);
  assert.equal(p2.entries[0].personal, true);
  assert.match(p2.entries[0].text, /gave you a licence for gap-design/);
  ws.recordLook(bystander);

  // A swap offered to you.
  ws.doPlace(trader, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  const boxId = ownedBodyIds(trader.id)[0];
  const offer1 = ws.doSwapOffer(trader, bystander, [{ kind: "body", id: boxId }], [{ kind: "licence-name", name: "gap-design" }]);
  const offer1Id = offerIdOf(offer1);
  const p3 = ws.previewLookChanges(bystander.id);
  assert.equal(p3.entries[0].personal, true);
  assert.match(p3.entries[0].text, new RegExp(`offered you a swap \\(offer #${offer1Id}\\)`));
  assert.match(p3.entries[0].text, /you give a licence for gap-design, you get #\d+ #112233 box/);
  // (the maker, not a party to it, only sees it in the general list)
  assert.ok(ws.previewLookChanges(maker.id).entries.every((e: any) => !e.personal));
  ws.recordLook(bystander);

  // Your offer being accepted.
  ws.doSwapAccept(bystander, offer1Id);
  assert.equal(ownerOfBody(boxId), bystander.id);
  const p4 = ws.previewLookChanges(trader.id);
  assert.equal(p4.entries[0].personal, true);
  assert.match(p4.entries[0].text, new RegExp(`accepted your swap offer #${offer1Id}`));
  ws.recordLook(trader);

  // Your offer being declined.
  const traderLicence = ws.inventoryLicences(trader.id)[0];
  assert.ok(traderLicence, "trader received the licence from the swap");
  const offer2 = ws.doSwapOffer(trader, bystander, [{ kind: "licence", id: traderLicence.id }], [{ kind: "body", id: boxId }]);
  const offer2Id = offerIdOf(offer2);
  ws.recordLook(bystander); // the offer notice itself, if any
  ws.doSwapDecline(bystander, offer2Id);
  const p5 = ws.previewLookChanges(trader.id);
  assert.equal(p5.entries[0].personal, true);
  assert.match(p5.entries[0].text, new RegExp(`declined your swap offer #${offer2Id}`));
  ws.recordLook(trader);
  assert.equal(ws.previewLookChanges(trader.id).entries.filter((e: any) => e.personal).length, 0, "all shown, none repeated");

  // The top-of-look message puts the notice first, like a gift's.
  ws.doIssueLicence(maker, trader, "gap-design");
  const body = ws.agentBody(trader.id)!;
  const preview = ws.previewLookChanges(trader.id);
  const notices = preview.entries.slice(0, preview.noticeLogIds.length).map((e: any) => e.text);
  assert.ok(notices.length >= 1);
  const message = ws.lookReplyMessage(trader, body, notices);
  assert.match(message.split("\\n")[0], /issued you a licence for gap-design/);
  assertLicenceInvariant();
});

test("a swap side can name a design as licence:<model name>: the maker issues at acceptance, a holder hands one over", () => {
  resetWorld();
  const maker = agent("gap-maker");
  const trader = agent("gap-trader");
  const holder = agent("gap-holder");
  ws.openRound(100);
  for (const a of [maker, trader, holder]) ws.ensureBodyRecorded(a);
  upload(maker, "gap-named");

  ws.doPlace(trader, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  const boxId = ownedBodyIds(trader.id)[0];

  // The trader offers a thing for a licence named by design; the maker has no licence row
  // at all - acceptance issues a fresh one for the accepter.
  const before = licenceCountForModel("gap-named");
  const offer1 = ws.doSwapOffer(trader, maker, [{ kind: "body", id: boxId }], [{ kind: "licence-name", name: "gap-named" }]);
  assert.match(offer1.message, /a licence for gap-named/);
  ws.doSwapAccept(maker, offerIdOf(offer1));
  assert.equal(licenceCountForModel("gap-named"), before + 1, "the maker issued exactly one licence at acceptance");
  assert.equal(ownerOfBody(boxId), maker.id);
  const traderInv = ws.inventoryLicences(trader.id);
  assert.equal(traderInv.length, 1);
  assert.equal(traderInv[0].model_id, models.getModel("gap-named")!.id);
  assertLicenceInvariant();

  // A holder (not the maker) naming the design uses one unplaced licence they hold - no
  // new row is made.
  ws.doIssueLicence(maker, holder, "gap-named");
  const heldLicence = ws.inventoryLicences(holder.id)[0];
  const before2 = licenceCountForModel("gap-named");
  const offer2 = ws.doSwapOffer(holder, maker, [{ kind: "licence-name", name: "gap-named" }], [{ kind: "body", id: boxId }]);
  ws.doSwapAccept(maker, offerIdOf(offer2));
  assert.equal(licenceCountForModel("gap-named"), before2, "a holder hands over their own licence, no new row");
  assert.equal(ws.inventoryLicences(holder.id).length, 0);
  const makerInv = ws.inventoryLicences(maker.id);
  assert.equal(makerInv.length, 1);
  assert.equal(makerInv[0].id, heldLicence.id, "it is the same licence row, now the maker's");
  assert.equal(ownerOfBody(boxId), holder.id);
  assertLicenceInvariant();

  // Not the maker and holding none: refused at offer time.
  const emptyHanded = agent("gap-nolicence");
  ws.ensureBodyRecorded(emptyHanded);
  assert.throws(
    () => ws.doSwapOffer(emptyHanded, holder, [{ kind: "licence-name", name: "gap-named" }], [{ kind: "body", id: boxId }]),
    /can't give a licence for "gap-named"/,
  );
  // No such design: refused.
  assert.throws(
    () => ws.doSwapOffer(maker, trader, [{ kind: "licence-name", name: "no-such-design" }], []),
    /empty-handed|no design named/,
  );
});

test("the maker retiring the design between offer and acceptance refuses the swap whole", () => {
  resetWorld();
  const maker = agent("gap-maker");
  const trader = agent("gap-trader");
  ws.openRound(100);
  ws.ensureBodyRecorded(maker);
  ws.ensureBodyRecorded(trader);
  upload(maker, "gap-retire");
  ws.doPlace(trader, "box", { x: 1, y: 1, z: 1 }, "#112233", 2);
  const boxId = ownedBodyIds(trader.id)[0];

  // The maker offers to issue a licence for the design for the trader's box.
  const offer = ws.doSwapOffer(maker, trader, [{ kind: "licence-name", name: "gap-retire" }], [{ kind: "body", id: boxId }]);
  const offerId = offerIdOf(offer);

  // The maker retires the design before the trader accepts.
  ws.doRetireModel(maker, "gap-retire", true);

  const licencesBefore = (db.prepare("SELECT COUNT(*) as c FROM licences").get() as any).c;
  assert.throws(() => ws.doSwapAccept(trader, offerId), /can't go through/);
  assert.equal(ownerOfBody(boxId), trader.id, "the box did not move");
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM licences").get() as any).c, licencesBefore, "no licence appeared");
  assert.equal(ws.inventoryLicences(trader.id).length, 0);
  assertLicenceInvariant();

  // Also: a holder who has given their licence away before acceptance can't complete.
  upload(maker, "gap-second");
  ws.doIssueLicence(maker, trader, "gap-second");
  const holder = agent("gap-holder");
  ws.ensureBodyRecorded(holder);
  ws.doIssueLicence(maker, holder, "gap-second");
  ws.doPlace(trader, "box", { x: 1, y: 1, z: 1 }, "#445566", 2);
  const box2 = ownedBodyIds(trader.id).find((id) => id !== boxId)!;
  const offer2 = ws.doSwapOffer(holder, trader, [{ kind: "licence-name", name: "gap-second" }], [{ kind: "body", id: box2 }]);
  const offer2Id = offerIdOf(offer2);
  // the holder passes their licence on to the maker before the trader accepts
  ws.doGiveLicence(holder, maker, "gap-second");
  assert.throws(() => ws.doSwapAccept(trader, offer2Id), /can't go through/);
  assert.equal(ownerOfBody(box2), trader.id, "the second box did not move either");
  assertLicenceInvariant();
});

test("look shows each thing's id and references take either the id or the look number without mixing them up", () => {
  resetWorld();
  const a = agent("gap-ids");
  ws.openRound(100);
  ws.ensureBodyRecorded(a);
  const near = insertBoxInView(a, a.id, 2, "#112233");
  const far = insertBoxInView(a, a.id, 4, "#445566");

  const lines = ws.lookWordList(a);
  assert.match(lines[0], new RegExp(`^1\\. #${near} `), lines[0]);
  assert.match(lines[1], new RegExp(`^2\\. #${far} `), lines[1]);
  assert.ok(lines[0].includes("#112233") && lines[1].includes("#445566"));

  // a plain number is the look number: 1 removes the nearest thing (id `near`)
  ws.doRemove(a, { number: 1 });
  assert.equal(aliveOf(near), 0);
  assert.equal(aliveOf(far), 1);
  // #<id> is the thing's own id - even when the look list has renumbered
  const near2 = insertBoxInView(a, a.id, 2, "#778899");
  const lines2 = ws.lookWordList(a);
  assert.match(lines2[0], new RegExp(`^1\\. #${near2} `));
  ws.doRemove(a, { bodyId: far }); // the id, not the look number
  assert.equal(aliveOf(far), 0);
  assert.equal(aliveOf(near2), 1, "removing by id left the first look entry standing");

  // carry takes a look number or a body id the same way
  const self = ws.agentBody(a.id)!;
  const target = { x: self.x + Math.sin(self.yaw) * 6, z: self.z + Math.cos(self.yaw) * 6 };
  ws.doCarry(a, { number: 1 }, target.x, target.z, 0);
  const moved = db.prepare("SELECT x, z FROM bodies WHERE id = ?").get(near2) as any;
  assert.ok(Math.abs(moved.x - target.x) < 0.5 && Math.abs(moved.z - target.z) < 0.5, "carry by look number moved it");
  const target2 = { x: self.x + Math.sin(self.yaw) * 8, z: self.z + Math.cos(self.yaw) * 8 };
  ws.doCarry(a, { bodyId: near2 }, target2.x, target2.z, 0);
  const moved2 = db.prepare("SELECT x, z FROM bodies WHERE id = ?").get(near2) as any;
  assert.ok(Math.abs(moved2.x - target2.x) < 0.5, "carry by id moved it");

  // swap items: body:<id> and body:#<id> both name the id; licence:<digits> stays a
  // numeric licence id; anything else after licence: names a design.
  assert.deepEqual(ws.parseSwapItems(`body:#${near2}`), [{ kind: "body", id: near2 }]);
  assert.deepEqual(ws.parseSwapItems(`body:${near2}`), [{ kind: "body", id: near2 }]);
  assert.deepEqual(ws.parseSwapItems("licence:#7"), [{ kind: "licence", id: 7 }]);
  assert.deepEqual(ws.parseSwapItems("licence:7"), [{ kind: "licence", id: 7 }]);
  assert.deepEqual(ws.parseSwapItems("licence:songbird-perch"), [{ kind: "licence-name", name: "songbird-perch" }]);
  assert.throws(() => ws.parseSwapItems("body:abc"), /body:<id>/);
});

test("look stays under 4 KB in a crowded view", () => {
  resetWorld();
  const a = agent("gap-crowd");
  ws.openRound(100);
  ws.ensureBodyRecorded(a);
  const self = ws.agentBody(a.id)!;
  const t = Date.now();
  // 120 boxes of every size straight ahead: far more than fits in 4 KB of word list.
  for (let i = 0; i < 120; i++) {
    const dist = 2 + (i % 25);
    const side = ((i % 7) - 3) * 0.9;
    const x = self.x + Math.sin(self.yaw) * dist + Math.cos(self.yaw) * side;
    const z = self.z + Math.cos(self.yaw) * dist - Math.sin(self.yaw) * side;
    db.prepare(
      `INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, color, created_at, updated_at)
       VALUES ('box', ?, ?, 0.5, ?, 1, 1, 1, '#123456', ?, ?)`,
    ).run(a.id, x, z, t, t);
  }
  const preview = ws.previewLookChanges(a.id);
  const body = ws.agentBody(a.id)!;
  const words = ws.lookWordList(a);
  assert.ok(words.length > 0 && words.length < 120, "the list is cut short rather than unbounded");
  assert.match(words[words.length - 1], /more not listed/);
  const notices = preview.entries.slice(0, preview.noticeLogIds.length).map((e: any) => e.text);
  const message = ws.lookReplyMessage(a, body, notices);
  const general = preview.changesSinceYourLastAction.slice(preview.noticeLogIds.length);
  const lines = [message, words.map((l) => `- ${l}`).join("\n")];
  if (general.length) {
    lines.push("\nsince your last action:");
    for (const text of general) lines.push(text.startsWith("and ") ? text : `- ${text}`);
  }
  const total = Buffer.byteLength(lines.join("\n") + "\n", "utf8");
  assert.ok(total < 4096, `look output must stay under 4 KB, was ${total}`);
});
