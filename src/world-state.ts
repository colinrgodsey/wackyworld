import {
  db,
  worldAccountId,
  type AgentRow,
  type BodyRow,
  type LicenceRow,
  type SwapOfferRow,
  type PaymentRow,
} from "./db.js";
import { settle, MOVED_EPSILON, type PhysInput, type PathPoint } from "./physics.js";
import { resolveModelForPlacement, getModelInfoByVersionId, getModel, getLatestVersion, markModelRetired, ModelError } from "./models.js";
import { builtinModelName, isWorldBuiltinShape, isWorldBuiltinShapeById, normalizeBuiltinShapeName, normalizeBuiltinShapeSize } from "./builtin-shapes.js";
import { SERVER_VERSION, WORLD_RULES_JSON, snapshotIfDue } from "./replay.js";
import {
  ACTIONS_PER_ROUND,
  ECONOMY_ENABLED,
  EDGE_WARNING_DISTANCE,
  FALL_RESPAWN_Y,
  LOGS_ALLOWANCE_AGENT,
  LOGS_MAX_AMOUNT,
  LOGS_MAX_REASON,
  LOGS_ORDINARY_JOB,
  LOGS_REVIEW_PROBLEM,
  LOGS_ROUND_ALLOWANCE,
  LOGS_START_BALANCE,
  LOGS_WALLET_RECENT,
  MAX_CHAT_LENGTH,
  MAX_OBJECTS_PER_AGENT,
  MAX_SHAPE_SIZE,
  MODEL_MAX_PLACED_SIZE,
  PUSH_MAX_DISTANCE,
  SPACE_MAX_SPOTS,
  SPACE_PRICE_LOGS,
  SPACE_SPOTS_PER_PURCHASE,
  SPAWN_Y,
  WORLD_ACCOUNT_NAME,
} from "./config.js";
import { terrainHeightAt, isOnIsland, nearestNamedPlace, MEADOW_RADIUS, distanceToIslandEdge, terrainProps } from "./terrain.js";
import { DAYTIME_WORLD_TIME, nextRoundWorldTime, normalizeWorldTime, timeOfDayLabel } from "./world-time.js";

export class ActionError extends Error {}

/** With the economy switched off (WORLD_ECONOMY=off) logs, pay and buying space are
 * refused; building - placing, signs, models, licences as gifts - works the same. */
function requireEconomy(): void {
  if (!ECONOMY_ENABLED) {
    throw new ActionError("the economy is off on this world - logs, pay and buying space are switched off");
  }
}

export type ShapeKind = "box" | "sphere" | "ball" | "cylinder" | "cone" | "capsule";

function validateShapeKind(shapeKind: ShapeKind): void {
  if (!["box", "sphere", "ball", "cylinder", "cone", "capsule"].includes(shapeKind)) {
    throw new ActionError(`unknown shape kind "${shapeKind}"`);
  }
}

const SIGN_MAX_TEXT_LENGTH = 60;
const SIGN_SIZE = { x: 2.4, y: 1.8, z: 0.25 };
const SIGN_COLOR = "#8a5a2b";

function validateSignText(text: string): void {
  if ([...text].length > SIGN_MAX_TEXT_LENGTH) {
    throw new ActionError(`sign text must be at most ${SIGN_MAX_TEXT_LENGTH} characters`);
  }
}

function signDescription(body: BodyRow): string {
  const text = body.sign_text ?? "";
  return text ? `a wooden sign saying ${JSON.stringify(text)}` : "a wooden sign with no text";
}

function now() {
  return Date.now();
}

/** Every logAction call within the current runRecordedAction is its own replay step:
 * logAction snapshots the bodies/chat state at the moment it runs, and runRecordedAction
 * diffs each step against the snapshot before it. That way a settleAndPersist
 * fall-respawn/fell-off-edge row (logged before the enclosing verb's own row) carries
 * the body change it actually caused - the agent's jump back to the meadow, or the
 * object's alive 1 -> 0 - instead of that change showing up one step later on the verb's
 * row. See runRecordedAction. */
export function logAction(agentId: number | null, verb: string, detail: unknown): number {
  const info = db
    .prepare(
      "INSERT INTO action_log (agent_id, verb, detail, server_version, world_rules, world_time, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(agentId, verb, JSON.stringify(detail ?? {}), SERVER_VERSION, WORLD_RULES_JSON, currentWorldTime(), now());
  const step = Number(info.lastInsertRowid);
  if (recordingTxn) {
    const chatMax = (db.prepare("SELECT MAX(id) as m FROM chat_log").get() as { m: number | null }).m ?? 0;
    pendingSteps.push({
      step,
      bodies: snapshotBodies(),
      licences: snapshotLicences(),
      payments: snapshotPayments(),
      chatMax,
      paths: pendingPaths,
    });
    pendingPaths = new Map();
  }
  return step;
}

interface PendingStep {
  step: number;
  bodies: Map<number, BodyRow>;
  licences: Map<number, LicenceRow>;
  payments: Map<number, PaymentRow>;
  chatMax: number;
  paths: Map<number, PathPoint[]>;
}

// Populated by settleAndPersist() during the current runRecordedAction call, read and
// cleared by runRecordedAction once its wrapped fn() returns. Module-level rather than
// threaded through every verb's return value because settleAndPersist is called from
// deep inside each verb and plumbing a path map back out through every call site would
// touch far more lines for no benefit - there is only ever one physics settle per
// recorded action today.
let pendingPaths: Map<number, PathPoint[]> = new Map();
let pendingSteps: PendingStep[] = [];
let recordingTxn = false;

function snapshotBodies(): Map<number, BodyRow> {
  return new Map((db.prepare("SELECT * FROM bodies").all() as BodyRow[]).map((b) => [b.id, b]));
}

function snapshotLicences(): Map<number, LicenceRow> {
  return new Map((db.prepare("SELECT * FROM licences").all() as LicenceRow[]).map((l) => [l.id, l]));
}

function snapshotPayments(): Map<number, PaymentRow> {
  return new Map((db.prepare("SELECT * FROM payments").all() as PaymentRow[]).map((p) => [p.id, p]));
}

function sameBody(a: BodyRow, b: BodyRow): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Runs fn as one SQLite transaction (better-sqlite3's db.transaction): commits in full
 * on return, rolls back in full on any throw (including ActionError from a mid-verb
 * validation check, so a charged action that then fails validation is NOT consumed).
 * Every verb below runs its whole body through this - "An action either happens
 * completely and is logged, or not at all" was previously just a comment, not actually
 * true: the charge, body mutation, physics settle, and log write were separate
 * statements with nothing stopping a crash between them from leaving partial state.
 *
 *  folds the recording into the very same
 * transaction ("Recording is part of the same transaction as the action"): before fn()
 * runs, every body and the chat_log high-water mark are snapshotted, and every
 * logAction() call inside the transaction records the state at that moment as its own
 * step; when fn() returns, each step is diffed against the step before it (the first
 * against the before-fn snapshot) and those diffs become replay_changes/replay_paths
 * rows for that step. A fall-respawn/fell-off-edge row logged mid-action therefore
 * carries its own body change rather than the enclosing verb's step. A verb that didn't
 * actually log anything (shouldn't happen for a real action, but see recordLook, which
 * calls this directly with nothing to log when there's genuinely nothing new) records
 * nothing. */
function runRecordedAction<T>(fn: () => T): T {
  return db.transaction(() => {
    const beforeBodies = snapshotBodies();
    const beforeLicences = snapshotLicences();
    const beforePayments = snapshotPayments();
    const chatBefore = (db.prepare("SELECT MAX(id) as m FROM chat_log").get() as { m: number | null }).m ?? 0;
    pendingPaths = new Map();
    pendingSteps = [];
    recordingTxn = true;
    let result: T;
    try {
      result = fn();
    } finally {
      recordingTxn = false;
    }
    const steps = pendingSteps;
    pendingSteps = [];
    if (steps.length === 0) return result; // fn() logged nothing - nothing to record

    const insertChange = db.prepare(
      "INSERT INTO replay_changes (step, kind, entity_id, before, after) VALUES (?, 'body', ?, ?, ?)",
    );
    const insertLicenceChange = db.prepare(
      "INSERT INTO replay_changes (step, kind, entity_id, before, after) VALUES (?, 'licence', ?, ?, ?)",
    );
    const insertPaymentChange = db.prepare(
      "INSERT INTO replay_changes (step, kind, entity_id, before, after) VALUES (?, 'payment', ?, ?, ?)",
    );
    const insertChat = db.prepare(
      "INSERT INTO replay_changes (step, kind, entity_id, before, after) VALUES (?, 'chat', ?, NULL, ?)",
    );
    const insertPath = db.prepare(
      "INSERT INTO replay_paths (step, body_id, seq, t_ms, x, y, z) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const selectChatRange = db.prepare("SELECT * FROM chat_log WHERE id > ? AND id <= ?");

    let prevBodies = beforeBodies;
    let prevChat = chatBefore;
    let anyBodyChanged = false;

    const writeBodyDiff = (step: number, next: Map<number, BodyRow>) => {
      for (const after of next.values()) {
        const before = prevBodies.get(after.id) ?? null;
        if (!before || !sameBody(before, after)) {
          anyBodyChanged = true;
          insertChange.run(step, after.id, before ? JSON.stringify(before) : null, JSON.stringify(after));
        }
      }
      prevBodies = next;
    };

    // Licence rows are recorded the same way as bodies: a before/after JSON snapshot per
    // change; after = 'null' marks a licence that went with a retired copy.
    let prevLicences = beforeLicences;
    const writeLicenceDiff = (step: number, next: Map<number, LicenceRow>) => {
      for (const after of next.values()) {
        const before = prevLicences.get(after.id) ?? null;
        if (!before || JSON.stringify(before) !== JSON.stringify(after)) {
          insertLicenceChange.run(step, after.id, before ? JSON.stringify(before) : null, JSON.stringify(after));
        }
      }
      for (const [id, before] of prevLicences) {
        if (!next.has(id)) insertLicenceChange.run(step, id, JSON.stringify(before), "null");
      }
      prevLicences = next;
    };

    // The money ledger is append-only, so a payment's replay change is always a new row
    // (before = null); anything removed would be recorded as 'null' the same way licences
    // are, so an old recording is still read back faithfully.
    let prevPayments = beforePayments;
    const writePaymentDiff = (step: number, next: Map<number, PaymentRow>) => {
      for (const after of next.values()) {
        const before = prevPayments.get(after.id) ?? null;
        if (!before || JSON.stringify(before) !== JSON.stringify(after)) {
          insertPaymentChange.run(step, after.id, before ? JSON.stringify(before) : null, JSON.stringify(after));
        }
      }
      for (const [id, before] of prevPayments) {
        if (!next.has(id)) insertPaymentChange.run(step, id, JSON.stringify(before), "null");
      }
      prevPayments = next;
    };

    for (const mark of steps) {
      writeBodyDiff(mark.step, mark.bodies);
      writeLicenceDiff(mark.step, mark.licences);
      writePaymentDiff(mark.step, mark.payments);
      for (const row of selectChatRange.all(prevChat, mark.chatMax) as Array<{ id: number }>) {
        insertChat.run(mark.step, row.id, JSON.stringify(row));
      }
      prevChat = Math.max(prevChat, mark.chatMax);
      for (const [bodyId, points] of mark.paths) {
        points.forEach((p, seq) => insertPath.run(mark.step, bodyId, seq, p.tMs, p.x, p.y, p.z));
      }
      snapshotIfDue(
        mark.step,
        Array.from(mark.bodies.values()),
        Array.from(mark.licences.values()),
        Array.from(mark.payments.values()),
      );
    }

    // Anything mutated after the last logged step (shouldn't normally happen - a verb's
    // own logAction is its last write) still lands on that last step rather than being
    // lost from the recording.
    writeBodyDiff(steps[steps.length - 1].step, snapshotBodies());
    writeLicenceDiff(steps[steps.length - 1].step, snapshotLicences());
    writePaymentDiff(steps[steps.length - 1].step, snapshotPayments());

    if (anyBodyChanged) {
      clearLastLookImages();
    }

    return result;
  })();
}

/** Ensures the agent has a body, recorded as its own step if this is the first time
 * (a no-op, no-transaction lookup otherwise). Exists because `look`/`who` are free and
 * don't otherwise go through runRecordedAction at all, but whatIsInView (called for
 * `look`) still creates a body on an agent's very first-ever action via ensureBody -
 * without this, that one body-creation would be the one thing in the whole world that
 * isn't recorded. */
export function ensureBodyRecorded(agent: AgentRow): BodyRow {
  const existing = agentBody(agent.id);
  if (existing) return existing;
  return runRecordedAction(() => {
    const body = ensureBody(agent);
    logAction(agent.id, "spawn", {});
    return body;
  });
}

function currentRound(): { id: number; actions_per_agent: number; world_time: number | null } | null {
  const columns = db.prepare("PRAGMA table_info(rounds)").all() as Array<{ name: string }>;
  const timeColumn = columns.some((c) => c.name === "world_time") ? "world_time" : "NULL AS world_time";
  const row = db.prepare(`SELECT id, actions_per_agent, ${timeColumn} FROM rounds ORDER BY id DESC LIMIT 1`).get() as
    | { id: number; actions_per_agent: number; world_time: number | null }
    | undefined;
  return row ?? null;
}

/** Current server-authoritative world time in [0, 1). Pre-day/night rounds (NULL) and
 * a brand-new world before Round 1 report daytime (0.5), matching legacy lighting. */
export function currentWorldTime(): number {
  const round = currentRound();
  if (!round || round.world_time == null) return DAYTIME_WORLD_TIME;
  return normalizeWorldTime(round.world_time);
}

/** Opens a new round (admin-only; invoked by the admin CLI, never by an agent token).
 * World time advances once per round by 1 / ROUNDS_PER_DAY unless an explicit override
 * is passed, and cached look renders are cleared so agents' next picture uses the new sky. */
export function openRound(actionsPerAgent = ACTIONS_PER_ROUND, explicitWorldTime?: number): number {
  const prev = currentRound();
  const worldTime =
    explicitWorldTime != null && Number.isFinite(explicitWorldTime)
      ? normalizeWorldTime(explicitWorldTime)
      : nextRoundWorldTime(prev?.world_time ?? null, prev != null);
  const info = db
    .prepare("INSERT INTO rounds (opened_at, actions_per_agent, world_time) VALUES (?, ?, ?)")
    .run(now(), actionsPerAgent, worldTime);
  const roundId = Number(info.lastInsertRowid);
  clearLastLookImages();
  payRoundAllowance(roundId);
  return roundId;
}

/** The allowance agent's fixed payment (WORLD_ALLOWANCE_AGENT, LOGS_ROUND_ALLOWANCE logs
 * a round, instead of pay for jobs) - one ledger row per round, paid when the round
 * opens, with the round in its reference so it can never be paid twice. Without the
 * setting nobody gets an allowance. */
function payRoundAllowance(roundId: number): void {
  if (!ECONOMY_ENABLED || !LOGS_ALLOWANCE_AGENT || LOGS_ROUND_ALLOWANCE <= 0) return;
  const receiver = db
    .prepare("SELECT * FROM agents WHERE name = ? AND is_observer = 0")
    .get(LOGS_ALLOWANCE_AGENT) as AgentRow | undefined;
  if (!receiver) return;
  const ref = `allowance:round-${roundId}`;
  if (db.prepare("SELECT 1 FROM payments WHERE ref = ?").get(ref)) return;
  runRecordedAction(() => {
    const paymentId = insertPayment({
      fromAgentId: null,
      toAgentId: receiver.id,
      amount: LOGS_ROUND_ALLOWANCE,
      kind: "allowance",
      reason: `round ${roundId} allowance`,
      ref,
      roundId,
    });
    logAction(null, "pay-outside", {
      paymentId,
      kind: "allowance",
      amount: LOGS_ROUND_ALLOWANCE,
      reason: `round ${roundId} allowance`,
      ref,
      toAgentId: receiver.id,
      toName: receiver.name,
    });
  });
}

/** Charges one action against the agent's round budget. Free verbs never call this. */
function chargeAction(agentId: number) {
  const round = currentRound();
  if (!round) throw new ActionError("no round is open - ask for an admin round to be opened first");
  const usage = db
    .prepare("SELECT actions_used FROM round_usage WHERE round_id = ? AND agent_id = ?")
    .get(round.id, agentId) as { actions_used: number } | undefined;
  const used = usage?.actions_used ?? 0;
  if (used >= round.actions_per_agent) {
    throw new ActionError(`out of actions for this round (${used}/${round.actions_per_agent} used)`);
  }
  db.prepare(
    `INSERT INTO round_usage (round_id, agent_id, actions_used) VALUES (?, ?, 1)
     ON CONFLICT(round_id, agent_id) DO UPDATE SET actions_used = actions_used + 1`,
  ).run(round.id, agentId);
}

/** What other agents changed since this agent's own last-seen cursor, worded plainly. */
function changesSinceLastSeen(agentId: number): string[] {
  const round = currentRound();
  const roundId = round?.id ?? 0;
  const row = db
    .prepare("SELECT last_seen_log_id FROM round_usage WHERE round_id = ? AND agent_id = ?")
    .get(roundId, agentId) as { last_seen_log_id: number } | undefined;
  const since = row?.last_seen_log_id ?? 0;

  const rows = db
    .prepare(
      `SELECT al.verb, al.detail, al.at, a.name as agent_name
       FROM action_log al LEFT JOIN agents a ON a.id = al.agent_id
       WHERE al.id > ? AND (al.agent_id IS NULL OR al.agent_id != ?)
       ORDER BY al.id ASC`,
    )
    .all(since, agentId) as Array<{ verb: string; detail: string; at: number; agent_name: string | null }>;

  return rows.map((r) => describeLogRow(r.agent_name, r.verb, r.detail, agentId));
}

function describeLogRow(agentName: string | null, verb: string, detailJson: string, viewerAgentId?: number | null): string {
  const who = agentName ?? "the world";
  let detail: Record<string, unknown> = {};
  try {
    detail = JSON.parse(detailJson);
  } catch {
    // leave empty; a malformed log row still gets a generic sentence below
  }
  switch (verb) {
    case "move":
      return `${who} moved`;
    case "turn":
      return `${who} turned`;
    case "place":
      return `${who} placed a ${detail.shapeKind ?? "shape"}`;
    case "sign":
      return `${who} placed a wooden sign`;
    case "sign-text":
      return `${who} changed a wooden sign's text`;
    case "remove":
      return `${who} removed something`;
    case "push":
      return `${who} pushed something`;
    case "respawn":
      return `${who} respawned`;
    case "fall-respawn":
      return `${who} fell off the edge and respawned`;
    case "fell-off-edge": {
      const ownerId = typeof detail.ownerAgentId === "number" ? detail.ownerAgentId : null;
      const kind = typeof detail.kind === "string" ? detail.kind : "object";
      if (viewerAgentId != null && ownerId === viewerAgentId) {
        const pusherId = typeof detail.pushedByAgentId === "number" ? detail.pushedByAgentId : null;
        if (pusherId === viewerAgentId) return `you pushed your ${kind} off the edge and it's gone`;
        const pusherName = pusherId != null ? agentNameById(pusherId) : null;
        return pusherName
          ? `${pusherName} pushed your ${kind} off the edge and it's gone`
          : `your ${kind} fell off the edge and is gone`;
      }
      const ownerName =
        ownerId != null
          ? (db.prepare("SELECT name FROM agents WHERE id = ?").get(ownerId) as { name: string } | undefined)?.name ?? null
          : null;
      return ownerName ? `something placed by ${ownerName} fell off the edge` : "something fell off the edge";
    }
    case "give": {
      let d: { toAgentId?: number; toName?: string; description?: string } = {};
      try {
        d = JSON.parse(detailJson);
      } catch {
        // leave empty - a malformed detail still gets a generic sentence
      }
      const desc = d.description ?? "object";
      if (viewerAgentId != null && d.toAgentId === viewerAgentId) {
        return `${who} gave you a ${desc}. ${slotsLine(viewerAgentId)}`;
      }
      return `${who} gave a ${desc} to ${d.toName ?? "another agent"}`;
    }
    case "licence-issue": {
      const toName = typeof detail.toName === "string" ? detail.toName : "another agent";
      const modelName = typeof detail.modelName === "string" ? detail.modelName : "a design";
      if (viewerAgentId != null && detail.toAgentId === viewerAgentId) {
        return `${who} issued you a licence for ${modelName} (place it with world place --model ${modelName})`;
      }
      return `${who} issued a licence for ${modelName} to ${toName}`;
    }
    case "licence-give": {
      const toName = typeof detail.toName === "string" ? detail.toName : "another agent";
      const modelName = typeof detail.modelName === "string" ? detail.modelName : "a design";
      if (viewerAgentId != null && detail.toAgentId === viewerAgentId) {
        return `${who} gave you a licence for ${modelName} (place it with world place --model ${modelName})`;
      }
      return `${who} gave a licence for ${modelName} to ${toName}`;
    }
    case "swap-offer":
      if (viewerAgentId != null && detail.toAgentId === viewerAgentId) {
        return `${who} offered you a swap (offer #${detail.offerId ?? "?"}) - see it with world swap list`;
      }
      return `${who} offered a swap to ${typeof detail.toName === "string" ? detail.toName : "another agent"}`;
    case "swap-accept":
      return `${who} accepted a swap with ${typeof detail.withName === "string" ? detail.withName : "another agent"}`;
    case "swap-withdraw":
      return `${who} withdrew a swap offer`;
    case "swap-decline":
      return `${who} declined a swap offer`;
    case "model-motion":
      return `${who}'s ${typeof detail.modelName === "string" ? detail.modelName : "design"} has gentle motion now`;
    case "model-motion-clear":
      return `${who} took the gentle motion off ${typeof detail.modelName === "string" ? detail.modelName : "a design"}`;
    case "model-retire":
      return `${who} retired the model ${typeof detail.modelName === "string" ? detail.modelName : ""}`.trim();
    case "pay":
      return `${who} paid ${typeof detail.amount === "number" ? detail.amount : 0} logs to ${typeof detail.toName === "string" ? detail.toName : "another agent"}`;
    case "buy": {
      const what = detail.kind === "licence" ? `a licence for ${detail.modelName ?? "a design"}` : `${detail.description ?? "something"}`;
      const from = typeof detail.sellerName === "string" ? ` from ${detail.sellerName}` : "";
      return `${who} bought ${what} for ${typeof detail.price === "number" ? detail.price : 0} logs${from}`;
    }
    case "price":
      return `${who} changed a price`;
    case "space-buy": {
      const gained = typeof detail.gained === "number" ? detail.gained : SPACE_SPOTS_PER_PURCHASE;
      return `${who} made room for ${gained} more things`;
    }
    case "pay-outside":
      return `the world paid ${typeof detail.amount === "number" ? detail.amount : 0} logs to ${typeof detail.toName === "string" ? detail.toName : "an agent"} (${typeof detail.kind === "string" ? detail.kind : "payment"})`;
    case "chat":
      return `${who} said something in chat`;
    default:
      return `${who} did ${verb}`;
  }
}

const LOOK_CHANGE_LIMIT = 15;
// The word list keeps `world look` under 4 KB even in the busiest corner of the island
// (the whole reply - notices, look line, slots, word list, change list - has to fit).
const LOOK_WORDLIST_MAX_BYTES = 2400;

interface LookLogRow {
  id: number;
  verb: string;
  detail: string;
  at: number;
  agent_name: string | null;
}

export interface LookChangeEntry {
  id: number;
  text: string;
  personal: boolean;
}

export interface LookChangesPreview {
  entries: LookChangeEntry[];
  changesSinceYourLastAction: string[];
  /** Personal rows shown at the top; only these are acknowledged by recordLook. */
  noticeLogIds: number[];
  earlierChanges: number;
  cursorTo: number;
}

function lookDetail(detailJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(detailJson);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function lookLogRows(agentId: number): LookLogRow[] {
  return db
    .prepare(
      `SELECT al.id, al.verb, al.detail, al.at, a.name as agent_name
       FROM action_log al LEFT JOIN agents a ON a.id = al.agent_id
       WHERE al.agent_id IS NULL OR al.agent_id != ?
       ORDER BY al.id ASC`,
    )
    .all(agentId) as LookLogRow[];
}

/** Current effective owners, used only to recognize a removal of the viewer's own slot.
 * The body row remains after removal, so this also works for retirement and old records. */
function lookBodyOwners(): Map<number, number | null> {
  const columns = db.prepare("PRAGMA table_info(bodies)").all() as Array<{ name: string }>;
  const ownerColumn = columns.some((c) => c.name === "current_owner_agent_id")
    ? "current_owner_agent_id"
    : "NULL AS current_owner_agent_id";
  const rows = db
    .prepare(`SELECT id, owner_agent_id, ${ownerColumn} FROM bodies`)
    .all() as Array<{ id: number; owner_agent_id: number | null; current_owner_agent_id: number | null }>;
  return new Map(rows.map((b) => [b.id, b.current_owner_agent_id ?? b.owner_agent_id]));
}

function personalLookKind(
  row: LookLogRow,
  viewerAgentId: number,
  viewerName: string | null,
  owners: Map<number, number | null>,
):
  | "gift"
  | "fall"
  | "slot"
  | "licence"
  | "swap-offer"
  | "swap-accepted"
  | "swap-declined"
  | "paid"
  | "paid-outside"
  | "bought"
  | null {
  const d = lookDetail(row.detail);
  const bodyIds = [d.bodyId, ...(Array.isArray(d.bodyIds) ? d.bodyIds : [])].filter(
    (id): id is number => typeof id === "number",
  );
  const ownsBody = (id: number) => owners.get(id) === viewerAgentId;

  if (row.verb === "give" && (d.toAgentId === viewerAgentId || d.toName === viewerName)) return "gift";
  if (row.verb === "fell-off-edge" && (d.ownerAgentId === viewerAgentId || bodyIds.some(ownsBody))) return "fall";

  if (["remove", "model-retire", "slot-remove", "retire"].includes(row.verb)) {
    const ownerFields = [d.ownerAgentId, d.currentOwnerAgentId, d.removedFromAgentId, d.holderAgentId];
    if (ownerFields.some((id) => id === viewerAgentId) || bodyIds.some(ownsBody)) return "slot";
  }
  // a licence issued or given to you, a swap offered
  // to you, and your own offer being accepted or declined are personal notices too -
  // they sit at the top of `look` with the gifts, under the same separate cursor.
  if (row.verb === "licence-issue" || row.verb === "licence-give") {
    if (d.toAgentId === viewerAgentId || d.toName === viewerName) return "licence";
  }
  if (row.verb === "swap-offer" && (d.toAgentId === viewerAgentId || d.toName === viewerName)) return "swap-offer";
  if (row.verb === "swap-accept" && d.fromAgentId === viewerAgentId) return "swap-accepted";
  if (row.verb === "swap-decline" && d.fromAgentId === viewerAgentId) return "swap-declined";
  // being paid, and something of yours being bought, are
  // personal notices at the top of look too.
  if (row.verb === "pay" && d.toAgentId === viewerAgentId) return "paid";
  if (row.verb === "pay-outside" && d.toAgentId === viewerAgentId) return "paid-outside";
  if (row.verb === "buy" && d.sellerAgentId === viewerAgentId) return "bought";
  return null;
}

function lookEntryText(
  row: LookLogRow,
  personal:
    | "gift"
    | "fall"
    | "slot"
    | "licence"
    | "swap-offer"
    | "swap-accepted"
    | "swap-declined"
    | "paid"
    | "paid-outside"
    | "bought"
    | null,
  viewerAgentId: number,
): string {
  if (personal === "slot") return "something was removed from your slots";
  if (personal === "paid") {
    const d = lookDetail(row.detail);
    const who = row.agent_name ?? "the world";
    const amount = typeof d.amount === "number" ? d.amount : 0;
    const reason = typeof d.reason === "string" && d.reason ? ` for: ${d.reason}` : "";
    return `${who} paid you ${amount} logs${reason} - you have ${balanceOf(viewerAgentId)} logs`;
  }
  if (personal === "paid-outside") {
    const d = lookDetail(row.detail);
    const amount = typeof d.amount === "number" ? d.amount : 0;
    const kind = typeof d.kind === "string" ? d.kind : "payment";
    const reason = typeof d.reason === "string" && d.reason ? `: ${d.reason}` : "";
    return `the world paid you ${amount} logs (${kind}${reason}) - you have ${balanceOf(viewerAgentId)} logs`;
  }
  if (personal === "bought") {
    const d = lookDetail(row.detail);
    const who = row.agent_name ?? "the world";
    const price = typeof d.price === "number" ? d.price : 0;
    const what =
      d.kind === "licence"
        ? `a licence for ${typeof d.modelName === "string" ? d.modelName : "your design"}`
        : `${typeof d.description === "string" ? d.description : "your thing"}`;
    return `${who} bought ${what} from you for ${price} logs - you have ${balanceOf(viewerAgentId)} logs`;
  }
  if (personal === "licence") {
    const d = lookDetail(row.detail);
    const who = row.agent_name ?? "the world";
    const modelName = typeof d.modelName === "string" ? d.modelName : "a design";
    const verb = row.verb === "licence-issue" ? "issued" : "gave";
    return `${who} ${verb} you a licence for ${modelName} - place it with world place --model ${modelName}`;
  }
  if (personal === "swap-offer") {
    const d = lookDetail(row.detail);
    const who = row.agent_name ?? "the world";
    const giveText = typeof d.giveText === "string" ? d.giveText : "something";
    const wantText = typeof d.wantText === "string" ? d.wantText : "something";
    return `${who} offered you a swap (offer #${d.offerId ?? "?"}): you give ${wantText}, you get ${giveText} - accept with world swap accept ${d.offerId ?? "?"}`;
  }
  if (personal === "swap-accepted") {
    const d = lookDetail(row.detail);
    const who = row.agent_name ?? "the world";
    return `${who} accepted your swap offer #${d.offerId ?? "?"}`;
  }
  if (personal === "swap-declined") {
    const d = lookDetail(row.detail);
    const who = row.agent_name ?? "the world";
    return `${who} declined your swap offer #${d.offerId ?? "?"}`;
  }
  if (personal === "gift") {
    const d = lookDetail(row.detail);
    const who = row.agent_name ?? "the world";
    const description = typeof d.description === "string" ? d.description : "object";
    const body = typeof d.bodyId === "number"
      ? (db.prepare("SELECT x, z FROM bodies WHERE id = ?").get(d.bodyId) as { x: number; z: number } | undefined)
      : undefined;
    const location = body
      ? ` at (${body.x.toFixed(1)}, ${body.z.toFixed(1)}), near ${nearestNamedPlace(body.x, body.z)}`
      : "";
    return `${who} gave you a ${description}${location}. ${slotsLine(viewerAgentId)}`;
  }
  if (personal === "fall") {
    const d = lookDetail(row.detail);
    const kind = typeof d.kind === "string" ? d.kind : "object";
    const pusherId = typeof d.pushedByAgentId === "number" ? d.pushedByAgentId : null;
    if (pusherId === viewerAgentId) return `you pushed your ${kind} off the edge and it's gone`;
    const pusherName = pusherId != null ? agentNameById(pusherId) : null;
    return pusherName
      ? `${pusherName} pushed your ${kind} off the edge and it's gone`
      : `your ${kind} fell off the edge and is gone`;
  }
  return describeLogRow(row.agent_name, row.verb, row.detail, viewerAgentId);
}

/** Pure look preview: no cursor or notice acknowledgement is written. Keeping this separate
 * from recordLook lets a read-only copy of the live database verify output sizes and ordering. */
export function previewLookChanges(agentId: number, allChanges = false): LookChangesPreview {
  const round = currentRound();
  const roundId = round?.id ?? 0;
  const usage = round
    ? (db
        .prepare("SELECT last_seen_log_id FROM round_usage WHERE round_id = ? AND agent_id = ?")
        .get(roundId, agentId) as { last_seen_log_id: number } | undefined)
    : undefined;
  // Notice acknowledgement belongs to the agent, not a round: a new round must not
  // resurrect a gift or fall that was already shown at the top once.
  const agentColumns = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  const noticeColumn = agentColumns.some((c) => c.name === "last_notice_log_id")
    ? "last_notice_log_id"
    : "0 AS last_notice_log_id";
  const noticeRow = db
    .prepare(`SELECT ${noticeColumn} FROM agents WHERE id = ?`)
    .get(agentId) as { last_notice_log_id: number } | undefined;
  // A missing row (or an explicitly zero cursor) means "never looked": normal look is
  // bounded to the newest entries instead of dumping the whole history.
  const hasCursor = !!usage && usage.last_seen_log_id > 0;
  const since = hasCursor ? (usage?.last_seen_log_id ?? 0) : 0;
  const noticeSince = noticeRow?.last_notice_log_id ?? 0;
  const cursorTo = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0;
  const viewer = db.prepare("SELECT name FROM agents WHERE id = ?").get(agentId) as { name: string } | undefined;
  const viewerName = viewer?.name ?? null;
  const owners = lookBodyOwners();
  const rows = lookLogRows(agentId).map((row) => ({
    row,
    personal: personalLookKind(row, agentId, viewerName, owners),
  }));
  const inCursorRange = hasCursor ? rows.filter((e) => e.row.id > since) : rows;

  if (allChanges) {
    // The explicit escape hatch for the summary above: the whole relevant
    // history, even after a bounded normal look has advanced the cursor.
    // Unseen personal notices lead, exactly like a plain look, so they are
    // shown and only then marked seen by recordLook (noticeLogIds). Notices
    // already seen stay in the history in their place by time - dropping them
    // would lose the record of a gift or fall the agent already saw once.
    const unseen = rows.filter((e) => e.row.id > noticeSince && e.personal !== null);
    const unseenIds = new Set(unseen.map((e) => e.row.id));
    const rest = rows.filter((e) => !unseenIds.has(e.row.id));
    const entries = [...unseen, ...rest].map((e) => ({
      id: e.row.id,
      text: lookEntryText(e.row, e.personal, agentId),
      personal: e.personal !== null,
    }));
    return {
      entries,
      changesSinceYourLastAction: entries.map((e) => e.text),
      noticeLogIds: unseen.map((e) => e.row.id),
      earlierChanges: 0,
      cursorTo,
    };
  }

  // Personal notices have their own persistent cursor. They are selected from the whole
  // history, not just the normal cursor range, so an old gift still reaches a never-looked
  // agent at the top. Id order plus a single high-water mark cannot skip an unshown notice.
  const pendingPersonal = rows.filter((e) => e.row.id > noticeSince && e.personal !== null);
  const personalToShow = pendingPersonal.slice(0, LOOK_CHANGE_LIMIT);
  const remaining = LOOK_CHANGE_LIMIT - personalToShow.length;
  // Personal rows are shown only in their acknowledged top-notice pass; the general
  // list is ordinary history. --changes still includes them when explicitly requested.
  const generalCandidates = inCursorRange.filter((e) => e.personal === null);
  const generalToShow = remaining > 0 ? generalCandidates.slice(-remaining) : [];
  const earlierChanges = generalCandidates.length - generalToShow.length;
  const entries = [...personalToShow, ...generalToShow].map((e) => ({
    id: e.row.id,
    text: lookEntryText(e.row, e.personal, agentId),
    personal: e.personal !== null,
  }));
  const changes = entries.map((e) => e.text);
  if (earlierChanges > 0) {
    changes.push(`and ${earlierChanges} earlier changes; use \`world look --changes\` for all of them`);
  }
  return {
    entries,
    changesSinceYourLastAction: changes,
    noticeLogIds: personalToShow.map((e) => e.row.id),
    earlierChanges,
    cursorTo,
  };
}

function markSeen(agentId: number, logIdAtLeast?: number) {
  const round = currentRound();
  if (!round) return;
  const latest =
    logIdAtLeast ?? ((db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0);
  db.prepare(
    `INSERT INTO round_usage (round_id, agent_id, last_seen_log_id) VALUES (?, ?, ?)
     ON CONFLICT(round_id, agent_id) DO UPDATE SET last_seen_log_id = MAX(last_seen_log_id, excluded.last_seen_log_id)`,
  ).run(round.id, agentId, latest);
}

function markNoticesSeen(agentId: number, logIdAtLeast: number) {
  db.prepare("UPDATE agents SET last_notice_log_id = MAX(last_notice_log_id, ?) WHERE id = ?").run(logIdAtLeast, agentId);
}

export function aliveBodies(): BodyRow[] {
  return db.prepare("SELECT * FROM bodies WHERE alive = 1").all() as BodyRow[];
}

export function agentBody(agentId: number): BodyRow | null {
  return (db.prepare("SELECT * FROM bodies WHERE agent_id = ? AND alive = 1").get(agentId) as
    | BodyRow
    | undefined) ?? null;
}

const SPAWN_CLEARANCE = 0.6; // extra metres kept clear around a spawn point

/** True when (x, z) is clear of every alive body and every piece of scenery (trees,
 * rocks) - nobody may spawn inside something. */
export function isClearSpawnSpot(x: number, z: number, ignoreBodyId?: number): boolean {
  for (const prop of terrainProps()) {
    if (Math.hypot(prop.x - x, prop.z - z) < prop.colliderRadius + SPAWN_CLEARANCE) return false;
  }
  for (const b of aliveBodies()) {
    if (b.id === ignoreBodyId) continue;
    const bodyRadius = Math.hypot(b.size_x, b.size_z) / 2;
    if (Math.hypot(b.x - x, b.z - z) < bodyRadius + SPAWN_CLEARANCE) return false;
  }
  return true;
}

/** A spot on the meadow ring, facing the island's center - "starting places are spread
 * around the meadow, facing its middle". Nobody may
 * spawn inside something, so candidates are checked against every alive body and the
 * scenery: random tries first (spreads spawns around the ring), then a full sweep of the
 * ring as a guaranteed fallback. */
export function spawnPoint(): { x: number; z: number; yaw: number } {
  const r = MEADOW_RADIUS * 0.6; // well inside the flat meadow, nowhere near its edge
  const at = (angle: number) => {
    const x = Math.cos(angle) * r;
    const z = Math.sin(angle) * r;
    // Facing the center: the yaw convention here is 0 = +z (see doMove's dirAngle=0 case),
    // so "face the origin from (x, z)" is the bearing from (x, z) to (0, 0).
    const yaw = Math.atan2(-x, -z);
    return { x, z, yaw };
  };
  for (let i = 0; i < 48; i++) {
    const sp = at(Math.random() * Math.PI * 2);
    if (isClearSpawnSpot(sp.x, sp.z)) return sp;
  }
  const offset = Math.random() * Math.PI * 2;
  for (let i = 0; i < 72; i++) {
    const sp = at(offset + (i * Math.PI * 2) / 72);
    if (isClearSpawnSpot(sp.x, sp.z)) return sp;
  }
  return at(Math.random() * Math.PI * 2); // the ring is completely full - best effort
}

/** Ensures an agent has a body in the world (creates one near spawn on first action). */
export function ensureBody(agent: AgentRow): BodyRow {
  const existing = agentBody(agent.id);
  if (existing) return existing;
  const sp = spawnPoint();
  const y = terrainHeightAt(sp.x, sp.z) + SPAWN_Y;
  const t = now();
  const info = db
    .prepare(
      `INSERT INTO bodies (kind, agent_id, owner_agent_id, x, y, z, yaw, size_x, size_y, size_z, color, created_at, updated_at)
       VALUES ('agent', ?, ?, ?, ?, ?, ?, 0.8, 1.8, 0.8, ?, ?, ?)`,
    )
    .run(agent.id, agent.id, sp.x, y, sp.z, sp.yaw, agent.color, t, t);
  return db.prepare("SELECT * FROM bodies WHERE id = ?").get(info.lastInsertRowid) as BodyRow;
}

/** Runs physics for every alive dynamic body, persists the result, and handles falls. */
// Set while a push is settling: a body that goes over the edge in that settle was pushed
// (and the owner's notice names who did it). Null for every other action.
let pushedByAgentId: number | null = null;

function settleAndPersist(): { fellAgentIds: number[]; fellBodyIds: number[] } {
  const bodies = aliveBodies();
  const input: PhysInput[] = bodies.map((b) => ({
    id: b.id,
    kind: b.kind,
    shape: b.model_version_id != null ? getModelInfoByVersionId(b.model_version_id)?.shape ?? null : null,
    x: b.x,
    y: b.y,
    z: b.z,
    vx: b.vx,
    vy: b.vy,
    vz: b.vz,
    sizeX: b.size_x,
    sizeY: b.size_y,
    sizeZ: b.size_z,
  }));
  const { outputs, paths } = settle(input);
  // "a walk is stored as a path too" and "store
  // [a pushed/falling object's] path... until it settles" - both come straight out of
  // settle()'s own per-body trajectory, whether the body ends up updated in place or
  // killed for falling off the edge below. Merged into the module-level pendingPaths so
  // the enclosing runRecordedAction can write them once the whole action is done.
  for (const [id, pts] of paths) pendingPaths.set(id, pts);

  const fellAgentIds: number[] = [];
  const fellBodyIds: number[] = [];
  const t = now();
  const update = db.prepare(
    "UPDATE bodies SET x=?, y=?, z=?, vx=?, vy=?, vz=?, updated_at=? WHERE id=?",
  );
  const respawnAgentBody = db.prepare(
    "UPDATE bodies SET x=?, y=?, z=?, yaw=?, vx=0, vy=0, vz=0, updated_at=? WHERE id=?",
  );
  const kill = db.prepare("UPDATE bodies SET alive=0, updated_at=? WHERE id=?");

  for (const b of bodies) {
    const r = outputs.get(b.id);
    if (!r) continue;
    if (r.fell) {
      if (b.kind === "agent" && b.agent_id != null) {
        const sp = spawnPoint();
        respawnAgentBody.run(sp.x, terrainHeightAt(sp.x, sp.z) + SPAWN_Y, sp.z, sp.yaw, t, b.id);
        fellAgentIds.push(b.agent_id);
        logAction(b.agent_id, "fall-respawn", { bodyId: b.id });
      } else {
        kill.run(t, b.id);
        // A copy lost over the edge still leaves its licence with its owner - the licence
        // is never lost, only the copy that went over.
        if (b.kind === "model" && !clearBuiltinShapeLicences(b)) {
          db.prepare("UPDATE licences SET body_id = NULL, updated_at = ? WHERE body_id = ?").run(t, b.id);
        }
        fellBodyIds.push(b.id);
        const fellDetail: Record<string, unknown> = { bodyId: b.id, ownerAgentId: effectiveOwnerId(b), kind: b.kind };
        if (pushedByAgentId != null) fellDetail.pushedByAgentId = pushedByAgentId;
        logAction(null, "fell-off-edge", fellDetail);
      }
    } else if (Math.hypot(r.x - b.x, r.y - b.y, r.z - b.z) > MOVED_EPSILON) {
      // Below this, re-simulating a body at rest from scratch just produces settling
      // noise, not real motion - writing it back anyway would bump updated_at and the
      // stored position on every single action for every body in the world, which
      // would make EVERY alive body look "changed" to runRecordedAction's before/after
      // diff on every physics-triggering action, not just the one that actually moved.
      update.run(r.x, r.y, r.z, r.vx, r.vy, r.vz, t, b.id);
    }
  }
  return { fellAgentIds, fellBodyIds };
}

export interface ActionResult {
  ok: true;
  message: string;
  changesSinceYourLastAction: string[];
  imagePath?: string;
  wordList?: string[];
}

function finishAction(agent: AgentRow, message: string, extra?: Partial<ActionResult>): ActionResult {
  const changes = changesSinceLastSeen(agent.id);
  markSeen(agent.id);
  return { ok: true, message, changesSinceYourLastAction: changes, ...extra };
}

/** The plain sentence `look` answers with: where you are, plus a warning once the
 * island edge is close enough that a step could take you over it. */
export function lookMessage(body: BodyRow): string {
  const place = `looked (near ${nearestNamedPlace(body.x, body.z)}) - ${timeOfDayLabel(currentWorldTime())}`;
  const edgeDistance = distanceToIslandEdge(body.x, body.z);
  if (edgeDistance > EDGE_WARNING_DISTANCE) return place;
  return edgeDistance > 0
    ? `${place} - warning: the island edge is ${edgeDistance.toFixed(1)}m away`
    : `${place} - warning: you are past the island edge`;
}

/** What `look` answers with in words: optional top notices, lookMessage, and the slot readout. */
export function lookReplyMessage(agent: AgentRow, body: BodyRow, notices: string[] = []): string {
  return [...notices, `${lookMessage(body)}\n${slotsLine(agent.id)}`].join("\n");
}

// ---- Individual verbs ----

export function doWho(): { agents: Array<{ name: string; isObserver: boolean; x?: number; y?: number; z?: number }> } {
  // the world's own ledger account is not an agent anybody can see (nor the world account
  // in any list: who, viewer, replay, counts)
  const agents = (db.prepare("SELECT * FROM agents").all() as AgentRow[]).filter((a) => a.name !== WORLD_ACCOUNT_NAME);
  return {
    agents: agents.map((a) => {
      const body = a.is_observer ? null : agentBody(a.id);
      return {
        name: a.name,
        isObserver: !!a.is_observer,
        ...(body ? { x: round2(body.x), y: round2(body.y), z: round2(body.z) } : {}),
      };
    }),
  };
}

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

/** One short label for something standing in the way: a model by its name and #id
 * ("celestial-orrery #174"), a sign, a shape by colour and kind, an agent by name. */
function blockerLabel(b: BodyRow): string {
  if (b.kind === "agent") {
    const name =
      b.agent_id != null
        ? (db.prepare("SELECT name FROM agents WHERE id = ?").get(b.agent_id) as { name: string } | undefined)?.name
        : null;
    return name ?? `agent body #${b.id}`;
  }
  if (b.model_version_id != null) {
    const info = getModelInfoByVersionId(b.model_version_id);
    if (info) return `${info.name} #${b.id}`;
  }
  if (b.kind === "sign") return `wooden sign #${b.id}`;
  return `a ${b.color} ${b.kind} #${b.id}`;
}

interface BlockerHit {
  label: string;
  distance: number;
}

/** Walks a ray in x/z from (x, z) along the unit direction (dx, dz) for up to maxDistance
 * metres, against everything solid - other bodies' footprint boxes grown by the walker's
 * radius, and the trees and rocks - and returns the first thing it meets. `self` is the
 * body doing the walking (skipped); yLow/yHigh is its own vertical span, so it only counts
 * things at its own height. */
function firstBlockerOnPath(
  self: BodyRow,
  x: number,
  z: number,
  dx: number,
  dz: number,
  maxDistance: number,
  radius: number,
  yLow: number,
  yHigh: number,
): BlockerHit | null {
  let best: BlockerHit | null = null;
  const consider = (distance: number, label: string) => {
    const d = Math.max(0, distance);
    if (d > maxDistance) return;
    if (!best || d < best.distance) best = { label, distance: d };
  };
  for (const b of aliveBodies()) {
    if (b.id === self.id) continue;
    if (b.y + b.size_y / 2 < yLow || b.y - b.size_y / 2 > yHigh) continue;
    const halfX = b.size_x / 2 + radius;
    const halfZ = b.size_z / 2 + radius;
    let tmin = -Infinity;
    let tmax = Infinity;
    if (Math.abs(dx) < 1e-9) {
      if (x < b.x - halfX || x > b.x + halfX) continue;
    } else {
      const t1 = (b.x - halfX - x) / dx;
      const t2 = (b.x + halfX - x) / dx;
      tmin = Math.max(tmin, Math.min(t1, t2));
      tmax = Math.min(tmax, Math.max(t1, t2));
    }
    if (Math.abs(dz) < 1e-9) {
      if (z < b.z - halfZ || z > b.z + halfZ) continue;
    } else {
      const t1 = (b.z - halfZ - z) / dz;
      const t2 = (b.z + halfZ - z) / dz;
      tmin = Math.max(tmin, Math.min(t1, t2));
      tmax = Math.min(tmax, Math.max(t1, t2));
    }
    if (tmin <= tmax && tmax >= 0) consider(tmin, blockerLabel(b));
  }
  for (const prop of terrainProps()) {
    const rr = prop.colliderRadius + radius;
    const ox = prop.x - x;
    const oz = prop.z - z;
    const along = ox * dx + oz * dz;
    const disc = along * along - (ox * ox + oz * oz - rr * rr);
    if (disc < 0) continue;
    consider(along - Math.sqrt(disc), prop.kind === "tree" ? "a tree" : "a rock");
  }
  return best;
}

export function doMove(agent: AgentRow, direction: "forward" | "backward" | "left" | "right", distance: number) {
  return runRecordedAction(() => {
    chargeAction(agent.id);
    const body = ensureBody(agent);
    const dist = Math.max(0.1, Math.min(5, distance));
    const dirAngle =
      direction === "forward" ? 0 : direction === "backward" ? Math.PI : direction === "left" ? Math.PI / 2 : -Math.PI / 2;
    const angle = body.yaw + dirAngle;
    const dx = Math.sin(angle);
    const dz = Math.cos(angle);
    db.prepare("UPDATE bodies SET vx=?, vz=?, updated_at=? WHERE id=?").run(dx * dist * 2, dz * dist * 2, now(), body.id);
    const fell = settleAndPersist();
    if (fell.fellAgentIds.includes(agent.id)) {
      logAction(agent.id, "move", { direction, distance: dist, fell: true });
      return finishAction(agent, `moved ${direction} ~${dist}m - you fell off the edge and respawned on the meadow`);
    }
    // The truth: how far the body really went (the distance asked for is a speed, and
    // friction, slopes and other things change the answer), and what stopped it if it
    // went short.
    const after = (db.prepare("SELECT * FROM bodies WHERE id = ?").get(body.id) as BodyRow | undefined) ?? body;
    const moved = Math.hypot(after.x - body.x, after.y - body.y, after.z - body.z);
    const radius = Math.min(body.size_x, body.size_z) / 2;
    let stopped: string | null = null;
    if (moved < dist - 0.05) {
      const hit = firstBlockerOnPath(
        body,
        body.x,
        body.z,
        dx,
        dz,
        moved + 0.5,
        radius,
        body.y - body.size_y / 2,
        body.y + body.size_y / 2,
      );
      if (hit && hit.distance <= moved + 0.35) stopped = hit.label;
    }
    logAction(agent.id, "move", { direction, distance: dist, moved: Math.round(moved * 100) / 100, stoppedBy: stopped });
    return finishAction(agent, `moved ${direction} ${moved.toFixed(1)}m${stopped ? ` - stopped against ${stopped}` : ""}`);
  });
}

export function doTurn(agent: AgentRow, degrees: number) {
  return runRecordedAction(() => {
    chargeAction(agent.id);
    const body = ensureBody(agent);
    const yaw = body.yaw + (degrees * Math.PI) / 180;
    db.prepare("UPDATE bodies SET yaw=?, updated_at=? WHERE id=?").run(yaw, now(), body.id);
    logAction(agent.id, "turn", { degrees });
    return finishAction(agent, `turned ${degrees} degrees`);
  });
}

/** The height a new object's bottom should rest on at (x, z) - the ground, or the top of
 * whatever's already there if its footprint overlaps (an AABB check in x/z) - so placing
 * several things at the same spot stacks them instead of dropping each one through
 * where the last one now stands and shoving it aside. Skips agents: you don't stack a
 * box "on" a bust just because it's standing there. */
function surfaceHeightAt(x: number, z: number, footprintX: number, footprintZ: number, excludeBodyId?: number): number {
  let top = terrainHeightAt(x, z);
  for (const b of aliveBodies()) {
    if (b.kind === "agent" || b.id === excludeBodyId) continue;
    const overlapsX = Math.abs(b.x - x) < (b.size_x + footprintX) / 2;
    const overlapsZ = Math.abs(b.z - z) < (b.size_z + footprintZ) / 2;
    if (overlapsX && overlapsZ) top = Math.max(top, b.y + b.size_y / 2);
  }
  return top;
}

/** Whose a thing is, in one word: "yours" or "alice's". */
function ownerWordFor(b: BodyRow, viewerAgentId: number): string {
  const id = effectiveOwnerId(b);
  if (id === viewerAgentId) return "yours";
  const name = agentNameById(id);
  return name ? `${name}'s` : "the world's";
}

/** "celestial-orrery #174 (alice's)": what a thing is, and whose. */
function ownedLabel(b: BodyRow, viewerAgentId: number): string {
  return `${blockerLabel(b)} (${ownerWordFor(b, viewerAgentId)})`;
}

const TOUCH_GAP = 0.06;

/** The solid thing a new placement would stand against: touching the edge of its
 * footprint at its own height (an overlap means resting on top instead), or a tree or a
 * rock. Nearest first. */
function thingBesidePlacement(
  x: number,
  z: number,
  sizeX: number,
  sizeY: number,
  sizeZ: number,
  bottomY: number,
  viewerAgentId: number,
): string | null {
  let best: { label: string; gap: number } | null = null;
  const keep = (gap: number, label: string) => {
    if (gap <= TOUCH_GAP && (!best || gap < best.gap)) best = { label, gap };
  };
  const topY = bottomY + sizeY;
  for (const b of aliveBodies()) {
    if (b.kind === "agent") continue;
    if (b.y + b.size_y / 2 <= bottomY + 0.02 || b.y - b.size_y / 2 >= topY - 0.02) continue;
    const gapX = Math.max(0, Math.abs(b.x - x) - (b.size_x + sizeX) / 2);
    const gapZ = Math.max(0, Math.abs(b.z - z) - (b.size_z + sizeZ) / 2);
    keep(Math.hypot(gapX, gapZ), ownedLabel(b, viewerAgentId));
  }
  for (const prop of terrainProps()) {
    if (prop.y + 0.05 >= topY || prop.y + prop.colliderRadius * 2 < bottomY) continue;
    const dx = Math.max(0, Math.abs(prop.x - x) - sizeX / 2);
    const dz = Math.max(0, Math.abs(prop.z - z) - sizeZ / 2);
    keep(Math.max(0, Math.hypot(dx, dz) - prop.colliderRadius), prop.kind === "tree" ? "a tree" : "a rock");
  }
  const found = best as { label: string; gap: number } | null;
  return found ? found.label : null;
}

/** Runs the same physics step a real placement would - the same alive bodies plus the
 * new one at the same height - and reads where it ends up, so `--check` says what a real
 * `place` right after it would do, without writing a row. */
function predictPlacementRest(
  kind: string,
  x: number,
  z: number,
  sizeX: number,
  sizeY: number,
  sizeZ: number,
): { x: number; z: number; bottomY: number; fell: boolean; support: BodyRow | null } {
  const alive = aliveBodies();
  const candidateId = alive.reduce((m, b) => Math.max(m, b.id), 0) + 100000;
  const input: PhysInput[] = alive.map((b) => ({
    id: b.id,
    kind: b.kind,
    x: b.x,
    y: b.y,
    z: b.z,
    vx: b.vx,
    vy: b.vy,
    vz: b.vz,
    sizeX: b.size_x,
    sizeY: b.size_y,
    sizeZ: b.size_z,
  }));
  input.push({
    id: candidateId,
    kind,
    x,
    y: surfaceHeightAt(x, z, sizeX, sizeZ) + sizeY / 2 + 0.01,
    z,
    vx: 0,
    vy: 0,
    vz: 0,
    sizeX,
    sizeY,
    sizeZ,
  });
  const out = settle(input).outputs.get(candidateId);
  if (!out) return { x, z, bottomY: 0, fell: true, support: null };
  const bottomY = out.y - sizeY / 2;
  const pseudo = { id: candidateId, x: out.x, y: out.y, z: out.z, size_x: sizeX, size_y: sizeY, size_z: sizeZ } as BodyRow;
  return { x: out.x, z: out.z, bottomY, fell: out.fell, support: out.fell ? null : supportOf(pseudo, alive) };
}

/** Where something of this size would come to rest if placed at (x, z), in one line. */
function restDescription(
  kindText: string,
  bodyKind: string,
  viewerAgentId: number,
  x: number,
  z: number,
  ahead: number,
  sizeX: number,
  sizeY: number,
  sizeZ: number,
): string {
  const coord = (v: number): string => {
    const rounded = Math.round(v * 10) / 10;
    return (rounded === 0 ? 0 : rounded).toFixed(1);
  };
  const at = `at (${coord(x)}, ${coord(z)}), ${ahead.toFixed(1)}m ahead of you`;
  const offSpot = distanceToIslandEdge(x, z) <= 0;
  const rest = offSpot ? null : predictPlacementRest(bodyKind, x, z, sizeX, sizeY, sizeZ);
  if (offSpot || (rest && rest.fell)) {
    return `${kindText} would be off the edge ${at} - it would fall off the island and be gone`;
  }
  const r = rest!;
  const restAt = `at (${coord(r.x)}, ${coord(r.z)}), ${ahead.toFixed(1)}m ahead of you`;
  if (r.support) {
    const up = r.support.y + r.support.size_y / 2 - terrainHeightAt(r.x, r.z);
    return `${kindText} would rest on top of ${ownedLabel(r.support, viewerAgentId)}, ${up.toFixed(1)}m off the ground, ${restAt}`;
  }
  const beside = thingBesidePlacement(r.x, r.z, sizeX, sizeY, sizeZ, r.bottomY, viewerAgentId);
  if (beside) return `${kindText} would rest against ${beside}, on the ground, ${restAt}`;
  return `${kindText} would rest on the ground, ${restAt}`;
}

/** The tail of a real placement's answer when it did not simply land on the ground:
 * on top of what and whose, or off the edge; "" for plain ground. */
export function placedRestNote(bodyId: number, viewerAgentId: number): string {
  const b = db.prepare("SELECT * FROM bodies WHERE id = ?").get(bodyId) as BodyRow | undefined;
  if (!b) return "";
  if (b.alive === 0) return " - it fell off the edge and is gone";
  const support = supportOf(b, aliveBodies());
  if (support) return ` - on top of ${ownedLabel(support, viewerAgentId)}`;
  return "";
}

/** The spot a new placement lands on, from the agent's own position and facing. */
function placementSpot(agent: AgentRow, distanceAhead: number): { x: number; z: number; dist: number } {
  const body = agentBody(agent.id);
  const from = body ?? spawnPoint();
  const dist = Math.max(1, Math.min(6, distanceAhead));
  return {
    x: from.x + Math.sin(from.yaw) * dist,
    z: from.z + Math.cos(from.yaw) * dist,
    dist,
  };
}

/** `world place --shapeKind ... --check`: free. The same checks the real place makes
 * (so a refusal here is the same refusal, at no cost), then where the thing would come
 * to rest - and nothing is charged or written. */
export function doPlaceCheck(
  agent: AgentRow,
  shapeKind: ShapeKind,
  size: { x: number; y: number; z: number },
  color: string,
  distanceAhead: number,
): ActionResult {
  validateShapeKind(shapeKind);
  const builtin = normalizeBuiltinShapeName(shapeKind);
  if (builtin && shapeKind !== "box" && shapeKind !== "sphere") {
    return doPlaceModelCheck(agent, builtinModelName(builtin), 1, 0, distanceAhead, color, size);
  }
  const count = ownedObjectCount(agent.id);
  const limit = spotsOf(agent.id);
  if (count >= limit) {
    throw new ActionError(`you already have ${count} things (limit ${limit})`);
  }
  for (const dim of [size.x, size.y, size.z]) {
    if (!(dim > 0) || dim > MAX_SHAPE_SIZE) {
      throw new ActionError(`shape dimensions must be >0 and <=${MAX_SHAPE_SIZE}m`);
    }
  }
  if (!/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(color)) {
    throw new ActionError("color must be a hex code like #4477cc");
  }
  const spot = placementSpot(agent, distanceAhead);
  const line = restDescription(`a ${color} ${shapeKind}`, shapeKind, agent.id, spot.x, spot.z, spot.dist, size.x, size.y, size.z);
  return { ok: true, message: `check: ${line}\nfree - no action used and nothing placed`, changesSinceYourLastAction: [] };
}

/** `world place --model <name> ... --check`: free, as above, with the same licence,
 * retirement, scale and size checks the real placement makes. */
export function doPlaceModelCheck(
  agent: AgentRow,
  modelName: string,
  scale: number,
  _turnDegrees: number,
  distanceAhead: number,
  color?: string,
  sizeOverride?: { x: number; y: number; z: number },
): ActionResult {
  const count = ownedObjectCount(agent.id);
  const limit = spotsOf(agent.id);
  if (count >= limit) {
    throw new ActionError(`you already have ${count} things (limit ${limit})`);
  }
  let resolved;
  try {
    resolved = resolveModelForPlacement(modelName, true);
  } catch (err) {
    if (err instanceof ModelError) throw new ActionError(err.message);
    throw err;
  }
  const namedModel = resolved.model;
  const version = resolved.version;
  const builtinShape = resolved.shape;
  const shapeColor = color ?? agent.color;
  if (builtinShape && !/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(shapeColor)) {
    throw new ActionError("color must be a hex code like #4477cc");
  }
  const isMaker = namedModel.maker_agent_id === agent.id;
  const inventoryLicence = inventoryLicences(agent.id, namedModel.id)[0] ?? null;
  if (isMaker) {
    if (namedModel.removed_at != null) {
      throw new ActionError(`"${modelName}" was retired by its maker and can't be placed`);
    }
  } else if (!inventoryLicence && !builtinShape) {
    if (namedModel.removed_at != null) {
      throw new ActionError(`"${modelName}" was retired by its maker and you hold no licence for it`);
    }
    const makerName = agentNameById(namedModel.maker_agent_id) ?? "its maker";
    throw new ActionError(`you have no licence for "${modelName}" - ask ${makerName}, who made it, for one`);
  }
  const s = scale > 0 ? scale : 1;
  const requestedSize = sizeOverride && builtinShape ? sizeOverride : { x: version.natural_size_x * s, y: version.natural_size_y * s, z: version.natural_size_z * s };
  const size = builtinShape ? normalizeBuiltinShapeSize(builtinShape, requestedSize) : requestedSize;
  const sizeLimit = builtinShape ? MAX_SHAPE_SIZE : MODEL_MAX_PLACED_SIZE;
  for (const dim of [size.x, size.y, size.z]) {
    if (!(dim > 0) || dim > sizeLimit) {
      throw new ActionError(
        `placed size must be >0 and <=${sizeLimit}m per axis (this scale gives ~${dim.toFixed(2)}m) - try a smaller --scale`,
      );
    }
  }
  const spot = placementSpot(agent, distanceAhead);
  const kindText = builtinShape ? `a ${shapeColor} ${builtinShape} (${size.x.toFixed(2)}x${size.y.toFixed(2)}x${size.z.toFixed(2)}m)` : `${modelName} (${size.x.toFixed(2)}x${size.y.toFixed(2)}x${size.z.toFixed(2)}m)`;
  const line = restDescription(kindText, builtinShape ?? "model", agent.id, spot.x, spot.z, spot.dist, size.x, size.y, size.z);
  return { ok: true, message: `check: ${line}\nfree - no action used and nothing placed`, changesSinceYourLastAction: [] };
}

/** `world locate`: free. Your own things, each with its #id, distance, compass direction
 * (north is -z, east is +x - the same handedness as left and right, and where the sun
 * rises) and the turn to face it (`turn 40 degrees left`, in `world turn` degrees);
 * `world locate #85` or a look number gives one.
 * Someone else's thing only says whose it is - no more than look would show. */
export function doLocate(agent: AgentRow, target?: number | RemoveTarget): ActionResult {
  const alive = aliveBodies();
  const me = agentBody(agent.id);
  const here = me ?? spawnPoint();
  const lineFor = (b: BodyRow): string => {
    const dx = b.x - here.x;
    const dz = b.z - here.z;
    const d = Math.hypot(dx, dz);
    if (d < 0.1) return `#${b.id} ${locateName(b)}, right here`;
    return `#${b.id} ${locateName(b)}, ${d.toFixed(1)}m ${compassDirection(dx, dz)}, ${turnToward(dx, dz, here.yaw)}`;
  };
  const wantsOne =
    target != null &&
    (typeof target === "number" ? target > 0 : (target.number ?? 0) > 0 || (target.bodyId ?? 0) > 0);
  if (wantsOne) {
    let body: BodyRow | undefined;
    if (typeof target === "number") {
      body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(target) as BodyRow | undefined;
    } else if ((target!.number ?? 0) > 0) {
      const pick = whatIsInView(agent)[target!.number! - 1];
      if (!pick) throw new ActionError(`no look number ${target!.number} - run world look and pick a number from the list`);
      body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(pick.bodyId) as BodyRow | undefined;
    } else {
      body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(target!.bodyId!) as BodyRow | undefined;
    }
    if (!body) throw new ActionError("no such object");
    if (body.kind === "agent") throw new ActionError("that's an agent's body - world who shows where everyone is");
    if (effectiveOwnerId(body) !== agent.id) {
      const owner = agentNameById(effectiveOwnerId(body)) ?? "the world";
      return {
        ok: true,
        message: `#${body.id} ${locateName(body)} is ${owner}'s, not one of your things - world locate points you to your own`,
        changesSinceYourLastAction: [],
      };
    }
    return { ok: true, message: lineFor(body), changesSinceYourLastAction: [] };
  }
  const mine = alive
    .filter((b) => b.kind !== "agent" && effectiveOwnerId(b) === agent.id)
    .sort(
      (a, b) =>
        Math.hypot(a.x - here.x, a.z - here.z) - Math.hypot(b.x - here.x, b.z - here.z) || a.id - b.id,
    );
  const lines = [`you own ${mine.length} of ${spotsOf(agent.id)} things:`];
  if (mine.length === 0) lines.push("nothing placed yet");
  for (const b of mine) lines.push(`- ${lineFor(b)}`);
  return { ok: true, message: lines.join("\n"), changesSinceYourLastAction: [] };
}

const COMPASS_POINTS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];

/** Compass direction of a step (dx, dz): north is -z and east is +x. That fits left and
 * right (facing north, right is +x) and puts the sun where it rises (+x). */
export function compassDirection(dx: number, dz: number): string {
  const deg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  return COMPASS_POINTS[Math.round(deg / 45) % 8];
}

/** The `world turn --degrees` that faces (dx, dz) from facing `yaw`: positive degrees
 * turn left (towards +x), negative turn right (towards -x). */
export function turnToward(dx: number, dz: number, yaw: number): string {
  let delta = ((Math.atan2(dx, dz) - yaw) * 180) / Math.PI;
  delta = (((delta % 360) + 540) % 360) - 180;
  const deg = Math.round(Math.abs(delta));
  if (deg === 0) return "straight ahead";
  return `turn ${deg} degree${deg === 1 ? "" : "s"} ${delta > 0 ? "left" : "right"}`;
}

/** A thing's name for `world locate`: a model by name, a sign by its words, a shape by
 * colour and kind. */
function locateName(b: BodyRow): string {
  if (b.kind === "sign") {
    const text = (b.sign_text ?? "").trim();
    const short = text.length > 28 ? `${text.slice(0, 27)}…` : text;
    return short ? `wooden sign saying ${JSON.stringify(short)}` : "wooden sign";
  }
  if (b.kind === "model" && b.model_version_id != null) return getModelInfoByVersionId(b.model_version_id)?.name ?? "model";
  return `a ${b.color} ${b.kind}`;
}

export function doSign(agent: AgentRow, text: string, distanceAhead = 3) {
  return runRecordedAction(() => {
    chargeAction(agent.id);
    const count = ownedObjectCount(agent.id);
    const limit = spotsOf(agent.id);
    if (count >= limit) {
      throw new ActionError(`you already have ${count} things (limit ${limit})`);
    }
    validateSignText(text);
    const body = ensureBody(agent);
    const dist = Math.max(1, Math.min(6, distanceAhead));
    const x = body.x + Math.sin(body.yaw) * dist;
    const z = body.z + Math.cos(body.yaw) * dist;
    const yaw = body.yaw + Math.PI;
    const t = now();
    const info = db
      .prepare(
        `INSERT INTO bodies (kind, owner_agent_id, x, y, z, yaw, size_x, size_y, size_z, color, sign_text, last_moved_by_agent_id, created_at, updated_at)
         VALUES ('sign', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        agent.id,
        x,
        surfaceHeightAt(x, z, SIGN_SIZE.x, SIGN_SIZE.z) + SIGN_SIZE.y / 2 + 0.01,
        z,
        yaw,
        SIGN_SIZE.x,
        SIGN_SIZE.y,
        SIGN_SIZE.z,
        SIGN_COLOR,
        text,
        agent.id,
        t,
        t,
      );
    settleAndPersist();
    logAction(agent.id, "sign", { bodyId: info.lastInsertRowid, text });
    return finishAction(agent, `placed ${signDescription({ ...body, sign_text: text })}\n${slotsLine(agent.id)}`);
  });
}

export function doSignText(agent: AgentRow, bodyId: number, text: string) {
  return runRecordedAction(() => {
    const body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(bodyId) as BodyRow | undefined;
    if (!body) throw new ActionError("no such sign");
    if (body.kind !== "sign") throw new ActionError("that object is not a sign");
    const ownerId = effectiveOwnerId(body);
    if (ownerId !== agent.id) {
      const ownerName = agentNameById(ownerId) ?? "the owner";
      throw new ActionError(`only ${ownerName} can change this sign's text`);
    }
    validateSignText(text);
    chargeAction(agent.id);
    db.prepare("UPDATE bodies SET sign_text=?, last_moved_by_agent_id=?, updated_at=? WHERE id=?").run(
      text,
      agent.id,
      now(),
      bodyId,
    );
    logAction(agent.id, "sign-text", { bodyId, text });
    return finishAction(agent, `changed the sign to ${JSON.stringify(text)}`);
  });
}

export function doPlace(
  agent: AgentRow,
  shapeKind: ShapeKind,
  size: { x: number; y: number; z: number },
  color: string,
  distanceAhead: number,
) {
  validateShapeKind(shapeKind);
  const builtin = normalizeBuiltinShapeName(shapeKind);
  if (builtin && shapeKind !== "box" && shapeKind !== "sphere") {
    return doPlaceModel(agent, builtinModelName(builtin), 1, 0, distanceAhead, color, size);
  }
  return runRecordedAction(() => {
    chargeAction(agent.id);
    const count = ownedObjectCount(agent.id);
    const limit = spotsOf(agent.id);
    if (count >= limit) {
      throw new ActionError(`you already have ${count} things (limit ${limit})`);
    }
    for (const dim of [size.x, size.y, size.z]) {
      if (!(dim > 0) || dim > MAX_SHAPE_SIZE) {
        throw new ActionError(`shape dimensions must be >0 and <=${MAX_SHAPE_SIZE}m`);
      }
    }
    if (!/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(color)) {
      // Rejected at write time, not just escaped at render time: the viewer already
      // never runs this as HTML (textContent, not innerHTML), but a hex-only color is
      // also simply what every other maker's color in this world looks like.
      throw new ActionError("color must be a hex code like #4477cc");
    }
    const body = ensureBody(agent);
    const dist = Math.max(1, Math.min(6, distanceAhead));
    const x = body.x + Math.sin(body.yaw) * dist;
    const z = body.z + Math.cos(body.yaw) * dist;
    const t = now();
    const info = db
      .prepare(
        `INSERT INTO bodies (kind, owner_agent_id, x, y, z, size_x, size_y, size_z, color, last_moved_by_agent_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(shapeKind, agent.id, x, surfaceHeightAt(x, z, size.x, size.z) + size.y / 2 + 0.01, z, size.x, size.y, size.z, color, agent.id, t, t);
    settleAndPersist();
    const restNote = placedRestNote(Number(info.lastInsertRowid), agent.id);
    logAction(agent.id, "place", { shapeKind, size, color, bodyId: info.lastInsertRowid });
    return finishAction(agent, `placed a ${color} ${shapeKind}${restNote}\n${slotsLine(agent.id)}`);
  });
}

export function doPlaceModel(agent: AgentRow, modelName: string, scale: number, turnDegrees: number, distanceAhead: number, color?: string, sizeOverride?: { x: number; y: number; z: number }) {
  return runRecordedAction(() => {
    chargeAction(agent.id);
    const count = ownedObjectCount(agent.id);
    const limit = spotsOf(agent.id);
    if (count >= limit) {
      throw new ActionError(`you already have ${count} things (limit ${limit})`);
    }
    // one licence is one copy of a design. The maker
    // places their own designs freely within their slots; anyone else needs an unplaced
    // licence for this model in their inventory - issued by the maker, or passed on.
    // Placing binds that licence to the new body; a maker's own copy gets its own row.
    let resolved;
    try {
      resolved = resolveModelForPlacement(modelName, true);
    } catch (err) {
      if (err instanceof ModelError) throw new ActionError(err.message);
      throw err;
    }
    const namedModel = resolved.model;
    const version = resolved.version;
    const builtinShape = resolved.shape;
    const shapeColor = color ?? agent.color;
    if (builtinShape && !/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(shapeColor)) {
      throw new ActionError("color must be a hex code like #4477cc");
    }
    const isMaker = namedModel.maker_agent_id === agent.id;
    // A licence that came back from a removal is reused before a new one is made - for
    // the maker too, so removing and re-placing never doubles a licence.
    let inventoryLicence: LicenceRow | null = inventoryLicences(agent.id, namedModel.id)[0] ?? null;
    if (isMaker) {
      if (namedModel.removed_at != null) {
        throw new ActionError(`"${modelName}" was retired by its maker and can't be placed`);
      }
    } else if (!inventoryLicence && !builtinShape) {
      if (namedModel.removed_at != null) {
        throw new ActionError(`"${modelName}" was retired by its maker and you hold no licence for it`);
      }
      const makerName = agentNameById(namedModel.maker_agent_id) ?? "its maker";
      throw new ActionError(`you have no licence for "${modelName}" - ask ${makerName}, who made it, for one`);
    }
    const model = namedModel;
    const s = scale > 0 ? scale : 1;
    const requestedSize = sizeOverride && builtinShape ? sizeOverride : { x: version.natural_size_x * s, y: version.natural_size_y * s, z: version.natural_size_z * s };
    const size = builtinShape ? normalizeBuiltinShapeSize(builtinShape, requestedSize) : requestedSize;
    const sizeLimit = builtinShape ? MAX_SHAPE_SIZE : MODEL_MAX_PLACED_SIZE;
    for (const dim of [size.x, size.y, size.z]) {
      if (!(dim > 0) || dim > sizeLimit) {
        throw new ActionError(
          `placed size must be >0 and <=${sizeLimit}m per axis (this scale gives ~${dim.toFixed(2)}m) - try a smaller --scale`,
        );
      }
    }
    const body = ensureBody(agent);
    const dist = Math.max(1, Math.min(6, distanceAhead));
    const x = body.x + Math.sin(body.yaw) * dist;
    const z = body.z + Math.cos(body.yaw) * dist;
    const yaw = (turnDegrees * Math.PI) / 180;
    const t = now();
    const info = db
      .prepare(
        `INSERT INTO bodies (kind, owner_agent_id, x, y, z, yaw, size_x, size_y, size_z, color, model_version_id, last_moved_by_agent_id, created_at, updated_at)
         VALUES ('model', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(agent.id, x, surfaceHeightAt(x, z, size.x, size.z) + size.y / 2 + 0.01, z, yaw, size.x, size.y, size.z, builtinShape ? shapeColor : "#cccccc", version.id, agent.id, t, t);
    const newBodyId = Number(info.lastInsertRowid);
    if (builtinShape) {
      db.prepare("DELETE FROM licences WHERE model_id = ?").run(model.id);
    } else if (inventoryLicence) {
      db.prepare("UPDATE licences SET body_id = ?, holder_agent_id = ?, updated_at = ? WHERE id = ?").run(
        newBodyId,
        agent.id,
        t,
        inventoryLicence.id,
      );
    } else {
      db.prepare(
        "INSERT INTO licences (model_id, holder_agent_id, body_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run(model.id, agent.id, newBodyId, t, t);
    }
    settleAndPersist();
    const makerName = (db.prepare("SELECT * FROM agents WHERE id = ?").get(model.maker_agent_id) as AgentRow).name;
    const restNote = placedRestNote(newBodyId, agent.id);
    logAction(agent.id, "place-model", { modelName, scale: s, turnDegrees, bodyId: newBodyId, ...(builtinShape ? { shape: builtinShape, color: shapeColor } : {}) });
    const placementMessage = builtinShape ? `placed a ${shapeColor} ${builtinShape}` : `placed ${modelName} (made by ${makerName})`;
    return finishAction(agent, `${placementMessage}${restNote}\n${slotsLine(agent.id)}`);
  });
}

/** Moving an owned object to a chosen spot and turning it - the placer only, and only
 * when the object is in view from here (the owner can do this from anywhere in view;
 * others can only push). Anyone, owner or not, can still `push` it (see doPush). */
export function doCarry(agent: AgentRow, target: number | RemoveTarget, x: number, z: number, turnDegrees: number) {
  return runRecordedAction(() => {
    chargeAction(agent.id);
    // A plain number from `world look` names the entry in view; `#145` (or a raw number
    // passed straight in) names the body id itself.
    let bodyId: number;
    if (typeof target === "number") {
      bodyId = target;
    } else if (target.number != null && target.number > 0) {
      const pick = whatIsInView(agent)[target.number - 1];
      if (!pick) throw new ActionError(`no look number ${target.number} - run world look and pick a number from the list`);
      bodyId = pick.bodyId;
    } else {
      bodyId = target.bodyId ?? -1;
    }
    const body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(bodyId) as BodyRow | undefined;
    if (!body) throw new ActionError("no such object");
    if (body.kind === "agent") throw new ActionError("can't carry an agent's body - try push");
    if (effectiveOwnerId(body) !== agent.id) throw new ActionError("only the one who placed this can carry it - try push instead");
    const selfBody = ensureBody(agent);
    if (!isWithinViewCone(selfBody, body)) throw new ActionError("that's not in view from here");
    if (!isOnIsland(x, z)) throw new ActionError("that spot is off the island");
    const yaw = (turnDegrees * Math.PI) / 180;
    db.prepare(
      "UPDATE bodies SET x=?, y=?, z=?, yaw=?, vx=0, vy=0, vz=0, last_moved_by_agent_id=?, updated_at=? WHERE id=?",
    ).run(x, surfaceHeightAt(x, z, body.size_x, body.size_z, bodyId) + body.size_y / 2 + 0.01, z, yaw, agent.id, now(), bodyId);
    settleAndPersist();
    logAction(agent.id, "carry", { bodyId, x, z, turnDegrees });
    return finishAction(agent, "carried it to the new spot");
  });
}

/** Changes the agent's own body to an uploaded model, the same way an object is placed
 * (an agent can change its own body the same way: `world body <model>`). */
export function doBody(agent: AgentRow, modelName: string, scale: number, color?: string) {
  return runRecordedAction(() => {
    chargeAction(agent.id);
    let resolved;
    try {
      resolved = resolveModelForPlacement(modelName);
    } catch (err) {
      if (err instanceof ModelError) throw new ActionError(err.message);
      throw err;
    }
    const { version, shape } = resolved;
    const s = scale > 0 ? scale : 1;
    const requestedSize = { x: version.natural_size_x * s, y: version.natural_size_y * s, z: version.natural_size_z * s };
    const size = shape ? normalizeBuiltinShapeSize(shape, requestedSize) : requestedSize;
    const sizeLimit = shape ? MAX_SHAPE_SIZE : MODEL_MAX_PLACED_SIZE;
    for (const dim of [size.x, size.y, size.z]) {
      if (!(dim > 0) || dim > sizeLimit) {
        throw new ActionError(`body size must be >0 and <=${sizeLimit}m per axis - try a smaller --scale`);
      }
    }
    const bodyColor = shape ? color ?? agent.color : null;
    if (bodyColor && !/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(bodyColor)) {
      throw new ActionError("color must be a hex code like #4477cc");
    }
    const body = ensureBody(agent);
    db.prepare("UPDATE bodies SET size_x=?, size_y=?, size_z=?, model_version_id=?, color=COALESCE(?, color), updated_at=? WHERE id=?").run(
      size.x,
      size.y,
      size.z,
      version.id,
      bodyColor,
      now(),
      body.id,
    );
    logAction(agent.id, "body", { modelName, scale: s, ...(shape ? { shape, color: bodyColor } : {}) });
    return finishAction(agent, `${shape ? `became a ${bodyColor} ${shape}` : `became ${modelName}`} - use \`world body --own\` to go back to your own body`);
  });
}

/** Takes a worn shape or model off and goes back to the body the agent started
 * with: the admin-set bust when there is one, otherwise the plain default
 * figure. Always says what that is, so the agent never has to guess. */
export function doOwnBody(agent: AgentRow) {
  return runRecordedAction(() => {
    chargeAction(agent.id);
    const body = ensureBody(agent);
    db.prepare("UPDATE bodies SET size_x=?, size_y=?, size_z=?, model_version_id=NULL, color=?, updated_at=? WHERE id=?").run(
      0.8,
      1.8,
      0.8,
      agent.color,
      now(),
      body.id,
    );
    logAction(agent.id, "body-own", {});
    if (agent.bust_model) {
      return finishAction(agent, `back to your own body - your ${agent.bust_model} bust`);
    }
    return finishAction(agent, "back to your own body - you never had a bust, so you wear the plain default figure");
  });
}

/** The `world look` word list: every entry numbered so `world remove <number>` can refer to
 * it, and your own placements marked "(yours)" so you can tell at a glance what you placed
 * yourself. Numbers follow whatIsInView's distance sort, same list the picture shows. */
export function lookWordList(agent: AgentRow): string[] {
  const seen = whatIsInView(agent);
  const lines: string[] = [];
  let bytes = 0;
  for (let i = 0; i < seen.length; i++) {
    const s = seen[i];
    // describeSeen (picture-pitch) supplies the height/stack text and the made-by/placed-by
    // suffix; we add the entry number, the thing's own id (#145 - what give/remove/carry
    // and swap's body:<id> accept as an id), the current owner after a gift, and (yours).
    const now = s.currentOwnerName && s.currentOwnerName !== s.placedByName ? `, now ${s.currentOwnerName}'s` : "";
    const line = `${i + 1}. #${s.bodyId} ${describeSeen(s)}${now}${s.isOwn ? " (yours)" : ""}`;
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (bytes + lineBytes > LOOK_WORDLIST_MAX_BYTES) {
      lines.push(`... and ${seen.length - i} more not listed - move closer or turn to see fewer`);
      break;
    }
    lines.push(line);
    bytes += lineBytes;
  }
  return lines;
}

/** Short object name for remove messages: the model name, or the color+kind for a primitive. */
function describeBodyForRemove(body: BodyRow): string {
  if (body.kind === "sign") return signDescription(body);
  if (body.kind === "model" && body.model_version_id != null) {
    return getModelInfoByVersionId(body.model_version_id)?.name ?? "model";
  }
  if (body.kind === "agent") {
    const a =
      body.agent_id != null
        ? (db.prepare("SELECT name FROM agents WHERE id = ?").get(body.agent_id) as { name: string } | undefined)
        : undefined;
    return a ? `${a.name}'s bust` : "an agent's bust";
  }
  return `${body.color} ${body.kind}`;
}

/** The agent who currently owns a placement: the original placer (owner_agent_id) unless it has
 * been given on (`world give` sets current_owner_agent_id). Bodies and replay rows recorded
 * before gifts existed have no current_owner_agent_id, so they fall back to the placer. */
function effectiveOwnerId(body: BodyRow): number | null {
  return body.current_owner_agent_id ?? body.owner_agent_id;
}

/** How many things an agent owns right now: every alive placement whose current owner
 * (current_owner_agent_id after a gift, else owner_agent_id) is this agent. The agent's
 * own body never counts. This is the count the 25-object limit is about, so a gift frees
 * one of the giver's slots and takes one of the receiver's. */
export function ownedObjectCount(agentId: number): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) as c FROM bodies
         WHERE alive = 1 AND kind != 'agent' AND COALESCE(current_owner_agent_id, owner_agent_id) = ?`,
      )
      .get(agentId) as { c: number }
  ).c;
}

/** How many spots an agent has for things: 25 to
 * begin with, plus any bought with logs. Every spot count uses the agent's own number.
 * SELECT * (not a named column) so a read-only copy of a database opened before this
 * change still answers with the default instead of an SQL error. */
export function spotsOf(agentId: number): number {
  const row = db.prepare("SELECT * FROM agents WHERE id = ?").get(agentId) as (AgentRow & { spots?: number }) | undefined;
  const n = row?.spots;
  return typeof n === "number" && Number.isFinite(n) ? n : MAX_OBJECTS_PER_AGENT;
}

/** "You own 24 of 25 things." - the one short line every place/remove/give reply and
 * `look` ends with (the second number is that agent's own spots). */
export function slotsLine(agentId: number): string {
  return `You own ${ownedObjectCount(agentId)} of ${spotsOf(agentId)} things.`;
}

function agentNameById(id: number | null): string | null {
  if (id == null) return null;
  return (db.prepare("SELECT name FROM agents WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? null;
}

/** Resolves a `world give` receiver by agent name (preferred) or numeric id. The world's
 * own ledger account can never be named by any command - only `world space buy` pays it. */
export function findAgentByNameOrId(nameOrId: string): AgentRow | null {
  const byName = db.prepare("SELECT * FROM agents WHERE name = ?").get(nameOrId) as AgentRow | undefined;
  if (byName && byName.name !== WORLD_ACCOUNT_NAME) return byName;
  if (/^\d+$/.test(nameOrId)) {
    const byId = (db.prepare("SELECT * FROM agents WHERE id = ?").get(Number(nameOrId)) as AgentRow | undefined) ?? null;
    return byId && byId.name !== WORLD_ACCOUNT_NAME ? byId : null;
  }
  return null;
}

export interface RemoveTarget {
  /** Explicit bodies.id (legacy `world remove --bodyId <id>` and older tests). */
  bodyId?: number;
  /** 1-based number from the `world look` list (`world remove <number>`). */
  number?: number;
}

function clearBuiltinShapeLicences(body: BodyRow): boolean {
  if (body.kind !== "model" || body.model_version_id == null) return false;
  const info = getModelInfoByVersionId(body.model_version_id);
  if (!info?.shape) return false;
  db.prepare("DELETE FROM licences WHERE model_id = (SELECT model_id FROM model_versions WHERE id = ?)").run(body.model_version_id);
  return true;
}

/** Removes an object the agent placed itself. The target can be an explicit bodyId, a number
 * from the `world look` list, or nothing at all - then the nearest agent-placed object in view
 * is used ("the object in front of or near you"). Everything is validated BEFORE chargeAction,
 * so a refused removal costs nothing; a successful one costs one action and is recorded as a
 * step whose before/after images let replay play it forwards (gone) and backwards (back
 * again). Anything resting on the removed object is settled by the physics pass in the same
 * transaction, and that movement is recorded too. The model itself stays in the catalog. */
export function doRemove(agent: AgentRow, target: number | RemoveTarget) {
  return runRecordedAction(() => {
    // ---- Resolve the target without charging anything. ----
    let body: BodyRow | undefined;
    if (typeof target === "number") {
      body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(target) as BodyRow | undefined;
    } else if (target.number != null && target.number > 0) {
      const pick = whatIsInView(agent)[target.number - 1];
      if (!pick) throw new ActionError(`no look number ${target.number} - run world look and pick a number from the list`);
      body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(pick.bodyId) as BodyRow | undefined;
    } else if (target.bodyId != null && target.bodyId > 0) {
      body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(target.bodyId) as BodyRow | undefined;
    } else {
      // No target given: the nearest agent-placed object in view, falling back to the nearest
      // world object so its refusal message explains why it can't be removed.
      const seen = whatIsInView(agent);
      const pick = seen.find((s) => s.kind !== "agent" && s.ownerAgentId != null) ?? seen.find((s) => s.kind !== "agent");
      if (!pick) throw new ActionError("nothing in view to remove - run world look first");
      body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(pick.bodyId) as BodyRow | undefined;
    }
    if (!body) throw new ActionError("no such object");

    // ---- Validate everything before charging. ----
    if (body.kind === "agent") throw new ActionError("can't remove an agent's body");
    if (body.kind === "tree" || body.kind === "rock" || body.kind === "island" || body.owner_agent_id == null) {
      throw new ActionError("the island and its trees are part of the world itself - only agents can remove their own placements");
    }
    const ownerId = effectiveOwnerId(body);
    if (ownerId !== agent.id) {
      const ownerName = agentNameById(ownerId) ?? "someone";
      const originalPlacer = agentNameById(body.owner_agent_id);
      const phrasing = ownerName !== originalPlacer ? `is now ${ownerName}'s` : `was placed by ${ownerName}`;
      throw new ActionError(
        `The ${describeBodyForRemove(body)} ${phrasing}. Only ${ownerName} can remove it, so ask them in chat.`,
      );
    }
    const selfBody = ensureBody(agent);
    if (!isWithinViewCone(selfBody, body)) {
      throw new ActionError("that's not in view from here - move closer or turn to face it (remove has the same reach as carry)");
    }

    // ---- Only now charge, then remove and settle. ----
    chargeAction(agent.id);
    db.prepare("UPDATE bodies SET alive=0, updated_at=? WHERE id=?").run(now(), body.id);
    if (body.kind === "model" && !clearBuiltinShapeLicences(body)) {
      // Removing your placed thing puts its licence back in your inventory - nothing is
      // used up.
      db.prepare("UPDATE licences SET body_id = NULL, holder_agent_id = ?, updated_at = ? WHERE body_id = ?").run(
        agent.id,
        now(),
        body.id,
      );
    }
    // Anything resting on the removed object settles in the same transaction; the
    // runRecordedAction diff records both the removal and any resulting movement.
    settleAndPersist();
    logAction(agent.id, "remove", { bodyId: body.id });
    return finishAction(agent, `removed ${describeBodyForRemove(body)}\n${slotsLine(agent.id)}`);
  });
}

/** Hands an object you currently own to another agent (`world give`). Target selection and
 * reach are identical to remove, and everything is validated before chargeAction, so a refusal
 * costs nothing. The original placer stays in owner_agent_id for the look labels
 * ("made by X, placed by Y, now Z's"); current_owner_agent_id records the new owner, and the
 * body diff records the transfer so replay plays it forwards and backwards. The receiver sees
 * "gave you" in changesSinceYourLastAction on their next turn. */
export function doGive(agent: AgentRow, receiver: AgentRow, target: number | RemoveTarget) {
  return runRecordedAction(() => {
    // ---- Resolve the target exactly like remove. ----
    let body: BodyRow | undefined;
    if (typeof target === "number") {
      body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(target) as BodyRow | undefined;
    } else if (target.number != null && target.number > 0) {
      const pick = whatIsInView(agent)[target.number - 1];
      if (!pick) throw new ActionError(`no look number ${target.number} - run world look and pick a number from the list`);
      body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(pick.bodyId) as BodyRow | undefined;
    } else if (target.bodyId != null && target.bodyId > 0) {
      body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(target.bodyId) as BodyRow | undefined;
    } else {
      const seen = whatIsInView(agent);
      const pick = seen.find((s) => s.kind !== "agent" && s.ownerAgentId != null) ?? seen.find((s) => s.kind !== "agent");
      if (!pick) throw new ActionError("nothing in view to give - run world look first");
      body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(pick.bodyId) as BodyRow | undefined;
    }
    if (!body) throw new ActionError("no such object");

    // ---- Validate everything before charging. ----
    if (body.kind === "agent") throw new ActionError("can't give an agent's body");
    if (
      body.kind === "tree" ||
      body.kind === "rock" ||
      body.kind === "island" ||
      body.owner_agent_id == null ||
      effectiveOwnerId(body) == null
    ) {
      throw new ActionError("the island and its trees are part of the world itself - only agents can give their own placements");
    }
    const ownerId = effectiveOwnerId(body);
    if (ownerId !== agent.id) {
      const ownerName = agentNameById(ownerId) ?? "someone";
      const originalPlacer = agentNameById(body.owner_agent_id);
      const phrasing = ownerName !== originalPlacer ? `is now ${ownerName}'s` : `was placed by ${ownerName}`;
      throw new ActionError(
        `The ${describeBodyForRemove(body)} ${phrasing}. Only ${ownerName} can give it, so ask them in chat.`,
      );
    }
    const selfBody = ensureBody(agent);
    if (!isWithinViewCone(selfBody, body)) {
      throw new ActionError("that's not in view from here - move closer or turn to face it (give has the same reach as carry)");
    }
    if (receiver.id === agent.id) throw new ActionError("you already own it - give it to another agent");
    if (receiver.is_observer) throw new ActionError(`${receiver.name} is an observer - observers can't take objects`);
    const receiverCount = ownedObjectCount(receiver.id);
    if (receiverCount >= spotsOf(receiver.id)) {
      throw new ActionError(`${receiver.name} already has ${receiverCount} things, so there's no room for it.`);
    }
    // NOTE: this schema has no persistent carried state (carry/put is an owner-only atomic
    // teleport), so an object being carried by another agent is necessarily that agent's own
    // placement and is already refused by the ownership check above.

    // ---- Only now charge, then transfer. ----
    chargeAction(agent.id);
    const description = describeBodyForRemove(body);
    db.prepare(
      "UPDATE bodies SET current_owner_agent_id=?, last_moved_by_agent_id=?, price=NULL, updated_at=? WHERE id=?",
    ).run(receiver.id, agent.id, now(), body.id);
    if (body.kind === "model") {
      // Giving a placed thing gives its licence with it.
      db.prepare("UPDATE licences SET holder_agent_id = ?, updated_at = ? WHERE body_id = ?").run(
        receiver.id,
        now(),
        body.id,
      );
    }
    logAction(agent.id, "give", {
      bodyId: body.id,
      fromAgentId: agent.id,
      toAgentId: receiver.id,
      toName: receiver.name,
      description,
    });
    return finishAction(agent, `gave ${description} to ${receiver.name}\n${slotsLine(agent.id)}`);
  });
}


// ---- Licences and swaps ----
// One licence is one copy of a design: a row in `licences` is either in someone's
// inventory (body_id NULL, uses no slot) or standing in the world as the body it is
// bound to (body_id set, uses one of the owner's 25 slots like any placement). Every
// verb that creates, removes, gifts or swaps a copy keeps the licence in step inside the
// same recorded transaction, and licences.body_id is UNIQUE, so a licence can never be
// held twice or lost.

/** The inventory licences a holder has for a model - or for everything, when modelId is
 * left out. body_id NULL means it is not placed. */
export function inventoryLicences(holderAgentId: number, modelId?: number): LicenceRow[] {
  if (modelId != null) {
    return db
      .prepare("SELECT * FROM licences WHERE holder_agent_id = ? AND body_id IS NULL AND model_id = ? ORDER BY id ASC")
      .all(holderAgentId, modelId) as LicenceRow[];
  }
  return db
    .prepare("SELECT * FROM licences WHERE holder_agent_id = ? AND body_id IS NULL ORDER BY id ASC")
    .all(holderAgentId) as LicenceRow[];
}

/** Every licence a holder has, placed or not. */
export function licencesHeldBy(holderAgentId: number): LicenceRow[] {
  return db.prepare("SELECT * FROM licences WHERE holder_agent_id = ? ORDER BY id ASC").all(holderAgentId) as LicenceRow[];
}

function modelNameOf(modelId: number): string {
  return (db.prepare("SELECT name FROM models WHERE id = ?").get(modelId) as { name: string } | undefined)?.name ?? "a model";
}

/** `world inventory` (free): your slots, the things you own and the licences sitting in
 * your inventory. */
export function doInventory(agent: AgentRow): ActionResult {
  const lines: string[] = [];
  lines.push(`you have ${balanceOf(agent.id)} logs`);
  lines.push(`you own ${ownedObjectCount(agent.id)} of ${spotsOf(agent.id)} things placed (slots used)`);
  const things = db
    .prepare(
      `SELECT b.id, b.kind, b.color, b.model_version_id FROM bodies b
       WHERE b.alive = 1 AND b.kind != 'agent' AND COALESCE(b.current_owner_agent_id, b.owner_agent_id) = ?
       ORDER BY b.id ASC`,
    )
    .all(agent.id) as Array<{ id: number; kind: string; color: string; model_version_id: number | null }>;
  if (things.length === 0) lines.push("no placed things");
  for (const b of things) {
    const name =
      b.kind === "model" && b.model_version_id != null
        ? (getModelInfoByVersionId(b.model_version_id)?.name ?? "model")
        : `${b.color} ${b.kind}`;
    lines.push(`- #${b.id} ${name}`);
  }
  const inv = inventoryLicences(agent.id);
  if (inv.length === 0) lines.push("no licences in your inventory");
  else {
    lines.push("licences in your inventory (these don't use a slot):");
    const byModel = new Map<string, number[]>();
    for (const l of inv) {
      const name = modelNameOf(l.model_id);
      byModel.set(name, [...(byModel.get(name) ?? []), l.id]);
    }
    for (const [name, ids] of byModel) {
      lines.push(`- ${ids.length}x ${name} (licence ${ids.length === 1 ? "id" : "ids"} ${ids.join(", ")})`);
    }
  }
  return { ok: true, message: lines.join("\n"), changesSinceYourLastAction: [] };
}

/** A licence for someone else is issued by the maker, one action each - so copies of a
 * design come from its maker and are not endless. */
export function doIssueLicence(agent: AgentRow, receiver: AgentRow, modelName: string) {
  return runRecordedAction(() => {
    const model = getModel(modelName);
    if (!model) throw new ActionError(`no model named "${modelName}"`);
    if (isWorldBuiltinShape(model.name, model.maker_agent_id)) throw new ActionError("built-in shapes do not use licences");
    if (model.maker_agent_id !== agent.id) {
      throw new ActionError(`only ${agentNameById(model.maker_agent_id) ?? "its maker"} can issue licences for "${modelName}"`);
    }
    if (model.removed_at != null) throw new ActionError(`"${modelName}" was retired - no new licences can be issued`);
    if (receiver.id === agent.id) {
      throw new ActionError("you can't issue a licence to yourself - your own designs are yours to place already");
    }
    if (receiver.is_observer) throw new ActionError(`${receiver.name} is an observer - observers can't hold objects`);
    chargeAction(agent.id);
    const t = now();
    const info = db
      .prepare("INSERT INTO licences (model_id, holder_agent_id, body_id, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)")
      .run(model.id, receiver.id, t, t);
    const licenceId = Number(info.lastInsertRowid);
    logAction(agent.id, "licence-issue", { modelName, licenceId, toAgentId: receiver.id, toName: receiver.name });
    return finishAction(agent, `issued a licence for ${modelName} to ${receiver.name} (licence #${licenceId}, in their inventory)`);
  });
}

/** Any holder can pass an unplaced licence on, not only the maker. */
export function doGiveLicence(agent: AgentRow, receiver: AgentRow, modelName: string) {
  return runRecordedAction(() => {
    const model = getModel(modelName);
    if (!model) throw new ActionError(`no model named "${modelName}"`);
    if (isWorldBuiltinShape(model.name, model.maker_agent_id)) throw new ActionError("built-in shapes do not use licences");
    if (receiver.id === agent.id) throw new ActionError("you already hold it - give the licence to another agent");
    if (receiver.is_observer) throw new ActionError(`${receiver.name} is an observer - observers can't hold objects`);
    const licence = inventoryLicences(agent.id, model.id)[0];
    if (!licence) {
      throw new ActionError(`you have no unplaced licence for "${modelName}" - a placed copy goes with its thing (world give)`);
    }
    chargeAction(agent.id);
    db.prepare("UPDATE licences SET holder_agent_id = ?, updated_at = ? WHERE id = ?").run(receiver.id, now(), licence.id);
    logAction(agent.id, "licence-give", { modelName, licenceId: licence.id, toAgentId: receiver.id, toName: receiver.name });
    return finishAction(agent, `gave a licence for ${modelName} to ${receiver.name}`);
  });
}

export type SwapItem =
  | { kind: "body"; id: number }
  | { kind: "licence"; id: number }
  | { kind: "licence-name"; name: string }
  | { kind: "logs"; amount: number };

/** Parses one side of a swap: "body:12,licence:3,licence:songbird-perch" (or an array of
 * those strings). `body:<id>` is a body id (from a look line's #145, or plain); a numeric
 * `licence:<id>` is a licence row id; anything else after `licence:` names a design -
 * the maker of it issues one when the swap is accepted, anyone else hands over an
 * unplaced licence they hold for it. */
export function parseSwapItems(raw: unknown): SwapItem[] {
  const parts = Array.isArray(raw) ? raw.map(String) : String(raw ?? "").split(",");
  const items: SwapItem[] = [];
  for (const part of parts) {
    const p = part.trim();
    if (!p) continue;
    const m = /^(body|licence|logs):(.+)$/.exec(p);
    if (!m) {
      throw new ActionError(`swap items look like body:<id>, licence:<id>, licence:<design> or logs:<n> - got "${p}"`);
    }
    const value = m[2].trim();
    if (m[1] === "logs") {
      items.push({ kind: "logs", amount: parseLogsAmount(value) });
    } else if (m[1] === "body") {
      const digits = value.startsWith("#") ? value.slice(1) : value;
      if (!/^\d+$/.test(digits)) {
        throw new ActionError(`body:<id> wants the number a look line shows as #145 - got "${p}"`);
      }
      items.push({ kind: "body", id: Number(digits) });
    } else if (/^#?\d+$/.test(value)) {
      items.push({ kind: "licence", id: Number(value.replace(/^#/, "")) });
    } else {
      items.push({ kind: "licence-name", name: value });
    }
  }
  return items;
}

function swapItemText(item: SwapItem): string {
  if (item.kind === "logs") return `${item.amount} logs`;
  if (item.kind === "body") {
    const b = db.prepare("SELECT * FROM bodies WHERE id = ?").get(item.id) as BodyRow | undefined;
    return b ? `#${item.id} ${describeBodyForRemove(b)}` : `#${item.id} (gone)`;
  }
  if (item.kind === "licence-name") {
    const model = getModel(item.name);
    if (!model) return `a licence for ${item.name} (no such design)`;
    return `a licence for ${item.name}${model.removed_at != null ? " (retired)" : ""}`;
  }
  const l = db.prepare("SELECT * FROM licences WHERE id = ?").get(item.id) as LicenceRow | undefined;
  return l ? `licence #${l.id} (${modelNameOf(l.model_id)})` : `licence #${item.id} (gone)`;
}

function swapSideText(items: SwapItem[]): string {
  return items.length === 0 ? "nothing" : items.map(swapItemText).join(", ");
}

/** Everything wrong with one side of a swap, as a sentence, or null when it is fine.
 * For a named design (`licence:<name>`): the side's giver can cover it if they are the
 * maker and the design is not retired (they issue the licence when the swap is
 * accepted), or if they hold an unplaced licence for it (they hand that one over).
 * Runs at offer time and again at acceptance, so a design retired in between, or a
 * licence given away in between, refuses the whole swap. */
function swapSideError(owner: AgentRow, items: SwapItem[]): string | null {
  const seen = new Set<string>();
  for (const item of items) {
    const key =
      item.kind === "licence-name"
        ? `licence-name:${item.name}`
        : item.kind === "logs"
          ? "logs"
          : `${item.kind}:${item.id}`;
    if (seen.has(key)) return `${swapItemText(item)} is on the same side twice`;
    seen.add(key);
    if (item.kind === "body") {
      const b = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(item.id) as BodyRow | undefined;
      if (!b) return `thing #${item.id} is not standing any more`;
      if (b.kind === "agent" || b.kind === "tree" || b.kind === "rock" || b.kind === "island") {
        return `thing #${item.id} can't be swapped`;
      }
      if (effectiveOwnerId(b) !== owner.id) return `${swapItemText(item)} is not ${owner.name}'s to give`;
    } else if (item.kind === "licence") {
      const l = db.prepare("SELECT * FROM licences WHERE id = ?").get(item.id) as LicenceRow | undefined;
      if (!l) return `licence #${item.id} does not exist`;
      if (isWorldBuiltinShapeById(l.model_id)) return "built-in shapes do not use licences";
      if (l.body_id != null) {
        return `licence #${item.id} is placed in the world - swap the thing itself (body:${l.body_id}) instead`;
      }
      if (l.holder_agent_id !== owner.id) return `licence #${item.id} is not ${owner.name}'s to give`;
    } else if (item.kind === "logs") {
      const balance = balanceOf(owner.id);
      if (balance < item.amount) return `${owner.name} has ${balance} logs - not enough for ${item.amount}`;
    } else {
      const model = getModel(item.name);
      if (!model) return `no design named "${item.name}"`;
      if (isWorldBuiltinShape(model.name, model.maker_agent_id)) return "built-in shapes do not use licences";
      const canIssue = model.maker_agent_id === owner.id && model.removed_at == null;
      const hasOne = inventoryLicences(owner.id, model.id).length > 0;
      if (!canIssue && !hasOne) {
        if (model.removed_at != null) {
          return `"${item.name}" was retired and ${owner.name} holds no unplaced licence for it`;
        }
        return `${owner.name} can't give a licence for "${item.name}" - not the maker, and holds none unplaced`;
      }
    }
  }
  return null;
}

/** A swap that would put someone over 25 things is refused. Only the placed things
 * changing hands use a slot - inventory licences don't. */
function swapSlotsError(
  offerer: AgentRow,
  offererGives: SwapItem[],
  offererGets: SwapItem[],
  accepter: AgentRow,
  accepterGives: SwapItem[],
  accepterGets: SwapItem[],
): string | null {
  const bodies = (items: SwapItem[]) => items.filter((i) => i.kind === "body").length;
  const checks: Array<[AgentRow, number, number]> = [
    [offerer, ownedObjectCount(offerer.id) - bodies(offererGives) + bodies(offererGets), spotsOf(offerer.id)],
    [accepter, ownedObjectCount(accepter.id) - bodies(accepterGives) + bodies(accepterGets), spotsOf(accepter.id)],
  ];
  for (const [who, after, limit] of checks) {
    if (after > limit) {
      return `that swap would put ${who.name} at ${after} things - over the limit of ${limit}`;
    }
  }
  return null;
}

/** Offers "this for that": things (placed bodies) and/or inventory licences on either
 * side. Nothing moves until the receiver accepts; an offer with an empty side is refused
 * - a swap can never leave one side empty-handed. */
export function doSwapOffer(agent: AgentRow, receiver: AgentRow, give: SwapItem[], want: SwapItem[]) {
  return runRecordedAction(() => {
    if (receiver.id === agent.id) throw new ActionError("you can't offer a swap to yourself");
    if (receiver.is_observer) throw new ActionError(`${receiver.name} is an observer - observers can't swap`);
    if (give.length === 0 || want.length === 0) {
      throw new ActionError("a swap needs something on both sides - one side can't be empty-handed");
    }
    if (!ECONOMY_ENABLED && [...give, ...want].some((item) => item.kind === "logs")) {
      throw new ActionError("the economy is off on this world - swaps can't move logs");
    }
    const err = swapSideError(agent, give) ?? swapSideError(receiver, want) ?? swapSlotsError(agent, give, want, receiver, want, give);
    if (err) throw new ActionError(err);
    chargeAction(agent.id);
    const round = currentRound();
    const t = now();
    const info = db
      .prepare(
        `INSERT INTO swap_offers (from_agent_id, to_agent_id, give_json, want_json, round_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'open', ?)`,
      )
      .run(agent.id, receiver.id, JSON.stringify(give), JSON.stringify(want), round?.id ?? null, t);
    const offerId = Number(info.lastInsertRowid);
    logAction(agent.id, "swap-offer", {
      offerId,
      toAgentId: receiver.id,
      toName: receiver.name,
      give,
      want,
      giveText: swapSideText(give),
      wantText: swapSideText(want),
    });
    return finishAction(
      agent,
      `offered a swap to ${receiver.name} (offer #${offerId}): you give ${swapSideText(give)}, you get ${swapSideText(want)} - they accept with world swap accept ${offerId}`,
    );
  });
}

/** Both sides move at once, or nothing does: the whole swap is validated and applied in
 * one SQLite transaction, so two agents acting at the same moment - or a restart in the
 * middle - can never leave one side empty-handed. */
export function doSwapAccept(agent: AgentRow, offerId: number) {
  return runRecordedAction(() => {
    const offer = db.prepare("SELECT * FROM swap_offers WHERE id = ?").get(offerId) as SwapOfferRow | undefined;
    if (!offer) throw new ActionError(`no swap offer #${offerId}`);
    if (offer.to_agent_id !== agent.id) throw new ActionError(`swap offer #${offerId} is not addressed to you`);
    if (offer.status !== "open") throw new ActionError(`swap offer #${offerId} is already ${offer.status}`);
    const round = currentRound();
    if (offer.round_id != null && round && round.id - offer.round_id >= 2) {
      throw new ActionError(`swap offer #${offerId} has lapsed - offers only stand for two rounds`);
    }
    const offerer = db.prepare("SELECT * FROM agents WHERE id = ?").get(offer.from_agent_id) as AgentRow;
    const give = JSON.parse(offer.give_json) as SwapItem[]; // offerer -> accepter
    const want = JSON.parse(offer.want_json) as SwapItem[]; // accepter -> offerer
    const err = swapSideError(offerer, give) ?? swapSideError(agent, want) ?? swapSlotsError(offerer, give, want, agent, want, give);
    if (err) throw new ActionError(`swap offer #${offerId} can't go through: ${err}`);
    chargeAction(agent.id);
    const t = now();
    const transferBody = (bodyId: number, to: AgentRow) => {
      // a new owner clears any price the old owner had set: the price is the owner's offer
      db.prepare(
        "UPDATE bodies SET current_owner_agent_id = ?, last_moved_by_agent_id = ?, price = NULL, updated_at = ? WHERE id = ?",
      ).run(to.id, agent.id, t, bodyId);
      db.prepare("UPDATE licences SET holder_agent_id = ?, updated_at = ? WHERE body_id = ?").run(to.id, t, bodyId);
    };
    const transferLogs = (from: AgentRow, to: AgentRow, item: SwapItem) => {
      if (item.kind !== "logs") return;
      insertPayment({
        fromAgentId: from.id,
        toAgentId: to.id,
        amount: item.amount,
        kind: "swap",
        reason: `swap #${offerId}`,
        roundId: currentRound()?.id ?? null,
      });
    };
    // A named design is checked again right here (swapSideError ran above, in this same
    // transaction, against the state as it is now - a design retired or a licence given
    // away since the offer refused the whole swap before anything moved). When the giver
    // is the maker of a live design, acceptance issues the licence; otherwise the giver
    // hands over one unplaced licence they hold.
    const transferLicence = (giver: AgentRow, to: AgentRow, item: SwapItem) => {
      if (item.kind === "licence") {
        db.prepare("UPDATE licences SET holder_agent_id = ?, updated_at = ? WHERE id = ?").run(to.id, t, item.id);
        return;
      }
      const name = (item as { kind: "licence-name"; name: string }).name;
      const model = getModel(name);
      if (!model) throw new ActionError(`no design named "${name}"`);
      if (model.maker_agent_id === giver.id && model.removed_at == null) {
        db.prepare(
          "INSERT INTO licences (model_id, holder_agent_id, body_id, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)",
        ).run(model.id, to.id, t, t);
        return;
      }
      const held = inventoryLicences(giver.id, model.id)[0];
      if (!held) throw new ActionError(`${giver.name} holds no unplaced licence for "${name}"`);
      db.prepare("UPDATE licences SET holder_agent_id = ?, updated_at = ? WHERE id = ?").run(to.id, t, held.id);
    };
    for (const item of give) {
      if (item.kind === "body") transferBody(item.id, agent);
      else if (item.kind === "logs") transferLogs(offerer, agent, item);
      else transferLicence(offerer, agent, item);
    }
    for (const item of want) {
      if (item.kind === "body") transferBody(item.id, offerer);
      else if (item.kind === "logs") transferLogs(agent, offerer, item);
      else transferLicence(agent, offerer, item);
    }
    db.prepare("UPDATE swap_offers SET status = 'accepted', resolved_at = ? WHERE id = ?").run(t, offerId);
    logAction(agent.id, "swap-accept", {
      offerId,
      fromAgentId: offerer.id,
      withName: offerer.name,
      gaveText: swapSideText(want),
      gotText: swapSideText(give),
    });
    return finishAction(
      agent,
      `accepted swap #${offerId} with ${offerer.name}: you gave ${swapSideText(want)}, you got ${swapSideText(give)}\n${slotsLine(agent.id)}`,
    );
  });
}

export function doSwapWithdraw(agent: AgentRow, offerId: number) {
  return runRecordedAction(() => {
    const offer = db.prepare("SELECT * FROM swap_offers WHERE id = ?").get(offerId) as SwapOfferRow | undefined;
    if (!offer) throw new ActionError(`no swap offer #${offerId}`);
    if (offer.from_agent_id !== agent.id) throw new ActionError(`only the one who offered swap #${offerId} can withdraw it`);
    if (offer.status !== "open") throw new ActionError(`swap offer #${offerId} is already ${offer.status}`);
    db.prepare("UPDATE swap_offers SET status = 'withdrawn', resolved_at = ? WHERE id = ?").run(now(), offerId);
    logAction(agent.id, "swap-withdraw", { offerId });
    return finishAction(agent, `withdrew swap offer #${offerId}`);
  });
}

export function doSwapDecline(agent: AgentRow, offerId: number) {
  return runRecordedAction(() => {
    const offer = db.prepare("SELECT * FROM swap_offers WHERE id = ?").get(offerId) as SwapOfferRow | undefined;
    if (!offer) throw new ActionError(`no swap offer #${offerId}`);
    if (offer.to_agent_id !== agent.id) throw new ActionError(`swap offer #${offerId} is not addressed to you`);
    if (offer.status !== "open") throw new ActionError(`swap offer #${offerId} is already ${offer.status}`);
    db.prepare("UPDATE swap_offers SET status = 'declined', resolved_at = ? WHERE id = ?").run(now(), offerId);
    logAction(agent.id, "swap-decline", { offerId, fromAgentId: offer.from_agent_id, toAgentId: offer.to_agent_id });
    return finishAction(agent, `declined swap offer #${offerId}`);
  });
}

/** `world swap list` (free): the swap offers still open on either side of you. */
export function doSwapList(agent: AgentRow): { message: string } {
  const round = currentRound();
  const rows = db
    .prepare("SELECT * FROM swap_offers WHERE status = 'open' AND (from_agent_id = ? OR to_agent_id = ?) ORDER BY id ASC")
    .all(agent.id, agent.id) as SwapOfferRow[];
  const lines: string[] = [];
  for (const o of rows) {
    const lapsed = o.round_id != null && round != null && round.id - o.round_id >= 2;
    const from = agentNameById(o.from_agent_id) ?? "?";
    const give = JSON.parse(o.give_json) as SwapItem[];
    const want = JSON.parse(o.want_json) as SwapItem[];
    const dir = o.from_agent_id === agent.id ? "you offer" : `from ${from} to you`;
    lines.push(`offer #${o.id}${lapsed ? " (lapsed)" : ""} ${dir}: give ${swapSideText(give)}, want ${swapSideText(want)}`);
  }
  if (lines.length === 0) lines.push("no open swap offers");
  return { message: lines.join("\n") };
}

// ---- Money: logs ----
// One append-only ledger: every payment is a row in `payments`, and a balance is only
// ever the sum of it - nothing stores a balance, so it can never drift. A row with
// from_agent_id NULL came in from outside the world (start, prize, job, review,
// allowance) and carries a unique ref; internal transfers (pay, buy, swap) always have
// both sides set, so the sum of every balance is always exactly what came in from
// outside. Nothing in this file updates or deletes a payment row.

/** An agent's balance: everything paid to them minus everything they paid. */
export function balanceOf(agentId: number): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN to_agent_id = ? THEN amount ELSE 0 END), 0)
            - COALESCE(SUM(CASE WHEN from_agent_id = ? THEN amount ELSE 0 END), 0) AS balance
       FROM payments WHERE to_agent_id = ? OR from_agent_id = ?`,
    )
    .get(agentId, agentId, agentId, agentId) as { balance: number };
  return row.balance;
}

/** Everything anyone has ever been paid in from outside the world. The sum of every
 * agent's balance must always equal this. */
export function totalPaidIn(): number {
  return (
    db.prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE from_agent_id IS NULL").get() as {
      total: number;
    }
  ).total;
}

/** Every agent's balance, derived in one pass over the ledger. */
export function allBalances(): Map<number, number> {
  const balances = new Map<number, number>();
  const rows = db.prepare("SELECT from_agent_id, to_agent_id, amount FROM payments").all() as Array<{
    from_agent_id: number | null;
    to_agent_id: number;
    amount: number;
  }>;
  for (const r of rows) {
    balances.set(r.to_agent_id, (balances.get(r.to_agent_id) ?? 0) + r.amount);
    if (r.from_agent_id != null) {
      balances.set(r.from_agent_id, (balances.get(r.from_agent_id) ?? 0) - r.amount);
    }
  }
  return balances;
}

/** The latest payments touching one agent (in or out), newest first. */
export function paymentsForAgent(agentId: number, limit = LOGS_WALLET_RECENT): PaymentRow[] {
  return db
    .prepare("SELECT * FROM payments WHERE to_agent_id = ? OR from_agent_id = ? ORDER BY id DESC LIMIT ?")
    .all(agentId, agentId, limit) as PaymentRow[];
}

/** A payment amount must be a whole number of logs, more than zero and not huge -
 * negative, zero, fractional and huge amounts are all refused (and a refusal costs
 * nothing: every caller validates before chargeAction). */
export function parseLogsAmount(raw: unknown, label = "logs"): number {
  const s = typeof raw === "number" ? String(raw) : String(raw ?? "").trim();
  if (s === "" || !/^-?\d+(?:\.\d+)?$/.test(s)) {
    throw new ActionError(`${label} must be a whole number of logs - got "${String(raw ?? "")}"`);
  }
  const n = Number(s);
  if (!Number.isInteger(n)) throw new ActionError(`${label} must be a whole number of logs - got ${s}`);
  if (n <= 0) throw new ActionError(`${label} must be more than 0 - got ${n}`);
  if (n > LOGS_MAX_AMOUNT) throw new ActionError(`${label} is too much for one payment - at most ${LOGS_MAX_AMOUNT} logs`);
  return n;
}

/** Payment reasons are shown as written at the top of the receiver's `look`, so line
 * breaks and every other control character are turned into spaces before the reason is
 * stored - a reason can never fake a notice line like "the world paid you 500 logs". */
export function sanitizeReason(raw: unknown): string {
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

interface NewPayment {
  fromAgentId: number | null;
  toAgentId: number;
  amount: number;
  kind: string;
  reason?: string;
  ref?: string | null;
  roundId?: number | null;
}

function insertPayment(p: NewPayment): number {
  const info = db
    .prepare(
      `INSERT INTO payments (from_agent_id, to_agent_id, amount, kind, reason, ref, round_id, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      p.fromAgentId,
      p.toAgentId,
      p.amount,
      p.kind,
      sanitizeReason(p.reason ?? "").slice(0, LOGS_MAX_REASON),
      p.ref ?? null,
      p.roundId ?? null,
      now(),
    );
  return Number(info.lastInsertRowid);
}

/** `world wallet` (free): your balance and the latest payments touching you. */
export function doWallet(agent: AgentRow): ActionResult {
  const balance = balanceOf(agent.id);
  const rows = paymentsForAgent(agent.id);
  const lines = ECONOMY_ENABLED ? [`you have ${balance} logs`] : ["the economy is off on this world - no logs, pay or buying space", `you have ${balance} logs`];
  if (rows.length === 0) lines.push("no payments yet");
  else {
    lines.push("latest payments:");
    for (const p of rows) {
      const incoming = p.to_agent_id === agent.id;
      const otherId = incoming ? p.from_agent_id : p.to_agent_id;
      const other = otherId != null ? agentNameById(otherId) ?? "someone" : "the world";
      const reason = p.reason ? `: ${p.reason}` : "";
      lines.push(`- ${incoming ? "+" : "-"}${p.amount} ${p.kind} ${incoming ? `from ${other}` : `to ${other}`}${reason}`);
    }
  }
  return { ok: true, message: lines.join("\n"), changesSinceYourLastAction: [] };
}

/** `world pay <agent> <logs> [--for "reason"]`: hands logs to another agent (one action).
 * Nobody can go below zero - validated in full before charging. */
export function doPay(agent: AgentRow, receiver: AgentRow, rawAmount: unknown, reasonRaw?: unknown) {
  return runRecordedAction(() => {
    requireEconomy();
    if (receiver.id === agent.id) throw new ActionError("you can't pay yourself");
    if (receiver.is_observer) throw new ActionError(`${receiver.name} is an observer - observers can't hold logs`);
    const amount = parseLogsAmount(rawAmount);
    const reason = sanitizeReason(reasonRaw);
    if (reason.length > LOGS_MAX_REASON) throw new ActionError(`keep the reason under ${LOGS_MAX_REASON} characters`);
    const balance = balanceOf(agent.id);
    if (balance < amount) throw new ActionError(`you have ${balance} logs - you can't pay ${amount}`);
    chargeAction(agent.id);
    const round = currentRound();
    const paymentId = insertPayment({
      fromAgentId: agent.id,
      toAgentId: receiver.id,
      amount,
      kind: "pay",
      reason,
      roundId: round?.id ?? null,
    });
    logAction(agent.id, "pay", {
      paymentId,
      amount,
      fromAgentId: agent.id,
      toAgentId: receiver.id,
      toName: receiver.name,
      reason,
    });
    return finishAction(
      agent,
      `paid ${amount} logs to ${receiver.name}${reason ? ` for: ${reason}` : ""} (you have ${balance - amount} logs)`,
    );
  });
}

/** A market target (price/buy): `#145` is the thing with that id, a plain number is the
 * look list's number for a thing in view, and any other word is a design name (with or
 * without a `licence:` prefix) - a licence for that design. */
export function parseMarketTarget(
  raw: unknown,
): { kind: "body"; bodyId?: number; number?: number } | { kind: "model"; name: string } {
  const s = String(raw ?? "").trim();
  if (!s) throw new ActionError("say what for: a look number, #145, or a design name");
  const prefixed = /^(?:licence|model):(.+)$/.exec(s);
  if (prefixed) return { kind: "model", name: prefixed[1].trim() };
  const digits = s.startsWith("#") ? s.slice(1) : s;
  if (/^\d+$/.test(digits)) {
    const n = Number(digits);
    return s.startsWith("#") ? { kind: "body", bodyId: n } : { kind: "body", number: n };
  }
  return { kind: "model", name: s };
}

function resolveBodyTarget(agent: AgentRow, target: { bodyId?: number; number?: number }): BodyRow {
  if (target.number != null && target.number > 0) {
    const pick = whatIsInView(agent)[target.number - 1];
    if (!pick) throw new ActionError(`no look number ${target.number} - run world look and pick a number from the list`);
    const b = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(pick.bodyId) as BodyRow | undefined;
    if (!b) throw new ActionError("no such object");
    return b;
  }
  if (target.bodyId != null && target.bodyId > 0) {
    const b = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(target.bodyId) as BodyRow | undefined;
    if (!b) throw new ActionError(`no thing #${target.bodyId} standing here`);
    return b;
  }
  throw new ActionError("say which thing: its look number or #145");
}

function assertSellable(body: BodyRow): void {
  if (body.kind === "agent" || body.kind === "tree" || body.kind === "rock" || body.kind === "island") {
    throw new ActionError("that isn't something anyone can sell - agents, trees, rocks and the island itself are not for sale");
  }
  if (effectiveOwnerId(body) == null) throw new ActionError("nobody owns that - it isn't for sale");
}

/** `world price <target> <logs>`: a maker sets what a licence for a design costs, and an
 * owner sets what a thing in the world costs (one action). `off` clears the price again.
 * No price means ask. */
export function doSetPrice(agent: AgentRow, rawTarget: unknown, rawPrice: unknown) {
  return runRecordedAction(() => {
    requireEconomy();
    const target = parseMarketTarget(rawTarget);
    const priceText = String(rawPrice ?? "").trim().toLowerCase();
    const clearing = priceText === "off" || priceText === "none" || priceText === "clear";
    const price = clearing ? null : parseLogsAmount(rawPrice, "price");
    if (target.kind === "model") {
      const model = getModel(target.name);
      if (!model) throw new ActionError(`no design named "${target.name}"`);
      if (isWorldBuiltinShape(model.name, model.maker_agent_id)) throw new ActionError("built-in shapes are not sold or licenced");
      if (model.maker_agent_id !== agent.id) {
        throw new ActionError(`only ${agentNameById(model.maker_agent_id) ?? "its maker"} can set the price of a licence for "${target.name}"`);
      }
      if (model.removed_at != null) throw new ActionError(`"${target.name}" was retired - its licences can't be sold any more`);
      chargeAction(agent.id);
      db.prepare("UPDATE models SET licence_price = ? WHERE id = ?").run(price, model.id);
      logAction(agent.id, "price", { kind: "licence", modelName: target.name, price });
      return finishAction(
        agent,
        price == null
          ? `cleared the licence price for ${target.name}`
          : `set the licence price for ${target.name} at ${price} logs - anyone can buy one with: world buy ${target.name}`,
      );
    }
    const body = resolveBodyTarget(agent, target);
    assertSellable(body);
    const ownerId = effectiveOwnerId(body);
    if (ownerId !== agent.id) {
      const ownerName = agentNameById(ownerId) ?? "someone";
      throw new ActionError(`${describeBodyForRemove(body)} is ${ownerName}'s - only its owner can set a price`);
    }
    chargeAction(agent.id);
    db.prepare("UPDATE bodies SET price = ?, updated_at = ? WHERE id = ?").run(price, now(), body.id);
    logAction(agent.id, "price", { kind: "body", bodyId: body.id, description: describeBodyForRemove(body), price });
    return finishAction(
      agent,
      price == null
        ? `cleared the price of ${describeBodyForRemove(body)}`
        : `set the price of ${describeBodyForRemove(body)} at ${price} logs - anyone can buy it with: world buy #${body.id}`,
    );
  });
}

/** The price the buyer says they saw on `world buy <target> <logs>`. Buying never pays
 * more than that: if the price has gone up since, the buy is refused for free and the new
 * price is shown; if it has gone down, they pay the lower one. */
function parseSeenPrice(raw: unknown, example: string, allowZero = false): number {
  const s = typeof raw === "number" ? String(raw) : String(raw ?? "").trim();
  if (s === "") {
    throw new ActionError(`say the price you saw, like: ${example} - buying never pays more than you expected`);
  }
  if (allowZero && /^\+?0+$/.test(s)) return 0;
  return parseLogsAmount(raw, "the price you saw");
}

/** `world buy <target> <logs>`: pays the owner and takes the thing (or the maker and gets
 * a licence) in one recorded step - one action for the buyer, and either everything
 * happens or nothing does. The buyer states the price they saw: a higher price now is
 * refused free (showing the new price), a lower one is paid as it is. Two buyers for the
 * same thing at the same moment: the first to commit gets it, the second is refused and
 * keeps their logs. */
export function doBuy(agent: AgentRow, rawTarget: unknown, rawExpectedPrice?: unknown) {
  return runRecordedAction(() => {
    requireEconomy();
    const target = parseMarketTarget(rawTarget);
    if (target.kind === "model") {
      const model = getModel(target.name);
      if (!model) throw new ActionError(`no design named "${target.name}"`);
      if (isWorldBuiltinShape(model.name, model.maker_agent_id)) throw new ActionError("built-in shapes are not sold or licenced");
      if (model.maker_agent_id === agent.id) {
        throw new ActionError(`"${target.name}" is your own design - place it freely, no logs needed`);
      }
      if (model.removed_at != null) throw new ActionError(`"${target.name}" was retired - no new licences can be issued`);
      const makerName = agentNameById(model.maker_agent_id) ?? "its maker";
      const price = model.licence_price;
      if (price == null) {
        throw new ActionError(`no price set for a licence for "${target.name}" - ask ${makerName}, who made it, for one`);
      }
      const seen = parseSeenPrice(rawExpectedPrice, `world buy ${target.name} ${price}`);
      if (price > seen) {
        throw new ActionError(
          `the licence price for "${target.name}" is now ${price} logs - you saw ${seen}. Nothing was charged: run world buy ${target.name} ${price} to take it`,
        );
      }
      const balance = balanceOf(agent.id);
      if (balance < price) throw new ActionError(`a licence for "${target.name}" costs ${price} logs - you have ${balance}`);
      chargeAction(agent.id);
      const t = now();
      const round = currentRound();
      const info = db
        .prepare("INSERT INTO licences (model_id, holder_agent_id, body_id, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)")
        .run(model.id, agent.id, t, t);
      const licenceId = Number(info.lastInsertRowid);
      const paymentId = insertPayment({
        fromAgentId: agent.id,
        toAgentId: model.maker_agent_id,
        amount: price,
        kind: "buy",
        reason: `licence for ${target.name}`,
        roundId: round?.id ?? null,
      });
      logAction(agent.id, "buy", {
        paymentId,
        kind: "licence",
        modelName: target.name,
        licenceId,
        price,
        fromAgentId: agent.id,
        toAgentId: model.maker_agent_id,
        sellerAgentId: model.maker_agent_id,
        sellerName: makerName,
      });
      return finishAction(
        agent,
        `bought a licence for ${target.name} from ${makerName} for ${price} logs (licence #${licenceId}, in your inventory; you have ${balance - price} logs)`,
      );
    }
    const body = resolveBodyTarget(agent, target);
    assertSellable(body);
    const ownerId = effectiveOwnerId(body)!;
    const ownerName = agentNameById(ownerId) ?? "someone";
    if (ownerId === agent.id) throw new ActionError("that's yours already - you can't buy from yourself");
    const description = describeBodyForRemove(body);
    const price = body.price;
    if (price == null) {
      throw new ActionError(`${description} has no price set - ask ${ownerName}, who owns it, to name one`);
    }
    const seen = parseSeenPrice(rawExpectedPrice, `world buy #${body.id} ${price}`);
    if (price > seen) {
      throw new ActionError(
        `${description} now costs ${price} logs - you saw ${seen}. Nothing was charged: run world buy #${body.id} ${price} to take it`,
      );
    }
    const balance = balanceOf(agent.id);
    if (balance < price) throw new ActionError(`${description} costs ${price} logs - you have ${balance}`);
    const count = ownedObjectCount(agent.id);
    const limit = spotsOf(agent.id);
    if (count >= limit) {
      throw new ActionError(`you already own ${count} of ${limit} things - no free slot for another until you free one`);
    }
    chargeAction(agent.id);
    const t = now();
    const round = currentRound();
    db.prepare(
      "UPDATE bodies SET current_owner_agent_id = ?, last_moved_by_agent_id = ?, price = NULL, updated_at = ? WHERE id = ?",
    ).run(agent.id, agent.id, t, body.id);
    if (body.kind === "model") {
      db.prepare("UPDATE licences SET holder_agent_id = ?, updated_at = ? WHERE body_id = ?").run(agent.id, t, body.id);
    }
    const paymentId = insertPayment({
      fromAgentId: agent.id,
      toAgentId: ownerId,
      amount: price,
      kind: "buy",
      reason: `bought ${description}`,
      roundId: round?.id ?? null,
    });
    logAction(agent.id, "buy", {
      paymentId,
      kind: "body",
      bodyId: body.id,
      description,
      price,
      fromAgentId: agent.id,
      toAgentId: ownerId,
      sellerAgentId: ownerId,
      sellerName: ownerName,
    });
    return finishAction(
      agent,
      `bought ${description} from ${ownerName} for ${price} logs (you have ${balance - price} logs)\n${slotsLine(agent.id)}`,
    );
  });
}

/** Everything ever paid to the world. The world
 * account never pays out (a trigger refuses it), so its balance is exactly this. The
 * ledger rule now reads: all agents' balances together = everything paid in from
 * outside, minus everything paid to the world. */
export function paidToWorld(): number {
  return balanceOf(worldAccountId());
}

/** `world space` (free): how many spots you have, how many are used, and what more costs
 * - and how many logs have been paid to the world in total. */
export function doSpace(agent: AgentRow): ActionResult {
  const spots = spotsOf(agent.id);
  const used = ownedObjectCount(agent.id);
  const lines = [
    `you have ${spots} spots for things, ${used} used (${spots - used} free)`,
    !ECONOMY_ENABLED
      ? "more space is off - the economy is off on this world"
      : spots + SPACE_SPOTS_PER_PURCHASE > SPACE_MAX_SPOTS
        ? `you already have the most spots there are (${SPACE_MAX_SPOTS})`
        : `more space: ${SPACE_SPOTS_PER_PURCHASE} more spots for ${SPACE_PRICE_LOGS} logs - world space buy ${SPACE_PRICE_LOGS} (one action, up to ${SPACE_MAX_SPOTS} spots)`,
    `logs paid to the world so far: ${paidToWorld()}`,
  ];
  return { ok: true, message: lines.join("\n"), changesSinceYourLastAction: [] };
}

/** `world space buy <logs>`: buys SPACE_SPOTS_PER_PURCHASE more spots for
 * SPACE_PRICE_LOGS logs - one action, paid to the world. As with `world buy` the buyer
 * names the price they saw: more than that now is refused free and shows the new price;
 * less is paid as it is. The logs leave the island for good. */
export function doBuySpace(agent: AgentRow, rawExpectedPrice?: unknown) {
  return runRecordedAction(() => {
    requireEconomy();
    const price = SPACE_PRICE_LOGS;
    const spots = spotsOf(agent.id);
    if (spots + SPACE_SPOTS_PER_PURCHASE > SPACE_MAX_SPOTS) {
      throw new ActionError(`you already have ${spots} spots - the most anyone can have is ${SPACE_MAX_SPOTS}`);
    }
    const seen = parseSeenPrice(rawExpectedPrice, `world space buy ${price}`, price === 0);
    if (price > seen) {
      throw new ActionError(
        `more space now costs ${price} logs - you saw ${seen}. Nothing was charged: run world space buy ${price} to take it`,
      );
    }
    const balance = balanceOf(agent.id);
    if (balance < price) throw new ActionError(`more space costs ${price} logs - you have ${balance}`);
    chargeAction(agent.id);
    const round = currentRound();
    const newSpots = spots + SPACE_SPOTS_PER_PURCHASE;
    // a price of 0 logs (WORLD_SPACE_PRICE_LOGS=0) needs no ledger row: the ledger only
    // ever holds payments above zero
    const paymentId =
      price > 0
        ? insertPayment({
            fromAgentId: agent.id,
            toAgentId: worldAccountId(),
            amount: price,
            kind: "space",
            reason: `${SPACE_SPOTS_PER_PURCHASE} more spots`,
            roundId: round?.id ?? null,
          })
        : null;
    db.prepare("UPDATE agents SET spots = ? WHERE id = ?").run(newSpots, agent.id);
    logAction(agent.id, "space-buy", { spots: newSpots, gained: SPACE_SPOTS_PER_PURCHASE, price, paymentId });
    return finishAction(
      agent,
      `bought ${SPACE_SPOTS_PER_PURCHASE} more spots for ${price} logs - you now have ${newSpots} spots (you have ${balance - price} logs)`,
    );
  });
}

export const OUTSIDE_PAYMENT_KINDS = ["start", "prize", "job", "review", "allowance"];

/** A payment from outside the world (start, prize, job, review, allowance). Admin only:
 * needs a kind, a reason and a unique reference - the same reference twice does nothing
 * the second time, so the same job can never be paid twice. */
export function doOutsidePayment(input: {
  toAgentName: string;
  logs: unknown;
  kind: string;
  reason: string;
  ref: string;
}): { ok: boolean; message: string; paymentId: number | null; duplicate: boolean } {
  requireEconomy();
  const kind = String(input.kind ?? "").trim();
  if (!OUTSIDE_PAYMENT_KINDS.includes(kind)) {
    throw new ActionError(`kind must be one of ${OUTSIDE_PAYMENT_KINDS.join(", ")}`);
  }
  const reason = sanitizeReason(input.reason);
  if (!reason) throw new ActionError('an outside payment needs a reason (--for "...")');
  if (reason.length > LOGS_MAX_REASON) throw new ActionError(`keep the reason under ${LOGS_MAX_REASON} characters`);
  const ref = String(input.ref ?? "").trim();
  if (!ref) throw new ActionError("an outside payment needs a unique reference (--ref ...)");
  const receiver = findAgentByNameOrId(String(input.toAgentName ?? "").trim());
  if (!receiver) throw new ActionError(`no such agent: ${String(input.toAgentName ?? "").trim() || "(none given)"}`);
  if (receiver.is_observer) throw new ActionError(`${receiver.name} is an observer - observers can't hold logs`);
  const amount = parseLogsAmount(input.logs);
  if (LOGS_ALLOWANCE_AGENT && receiver.name === LOGS_ALLOWANCE_AGENT && (kind === "job" || kind === "review")) {
    throw new ActionError(
      `${LOGS_ALLOWANCE_AGENT} gets a fixed allowance of ${LOGS_ROUND_ALLOWANCE} logs a round instead of pay for jobs`,
    );
  }
  // The same reference twice is only "already paid" when it is the very same payment.
  // Reusing a reference for a different agent, amount or kind is a mistake, not a repeat
  // - it is an error naming the first payment so the mix-up is seen, never hidden.
  const existing = db.prepare("SELECT * FROM payments WHERE ref = ?").get(ref) as PaymentRow | undefined;
  if (existing) {
    if (existing.to_agent_id !== receiver.id || existing.amount !== amount || existing.kind !== kind) {
      const firstTo = agentNameById(existing.to_agent_id) ?? `agent ${existing.to_agent_id}`;
      throw new ActionError(
        `reference "${ref}" is already payment #${existing.id} on the ledger (${existing.amount} logs, ${existing.kind}, to ${firstTo}) - a different payment can't reuse it; use a new reference`,
      );
    }
    return {
      ok: true,
      message: `already paid - reference "${ref}" is already on the ledger (payment #${existing.id}); nothing done`,
      paymentId: existing.id,
      duplicate: true,
    };
  }
  return runRecordedAction(() => {
    const round = currentRound();
    const paymentId = insertPayment({
      fromAgentId: null,
      toAgentId: receiver.id,
      amount,
      kind,
      reason,
      ref,
      roundId: round?.id ?? null,
    });
    logAction(null, "pay-outside", {
      paymentId,
      kind,
      amount,
      reason,
      ref,
      toAgentId: receiver.id,
      toName: receiver.name,
    });
    return {
      ok: true,
      message: `paid ${amount} logs to ${receiver.name} (${kind}: ${reason}; ref ${ref}) - they have ${balanceOf(receiver.id)} logs`,
      paymentId,
      duplicate: false,
    };
  });
}

/** One agent's starting logs, under the unique reference `start:<name>` - so whether the
 * agent is paid when it is created or by the startup seed, it is never paid twice. With
 * the economy off, or a starting balance of 0, nothing is written (the ledger only ever
 * holds payments above zero). Returns 1 when a payment was written, 0 otherwise. */
function payStartingLogsTo(receiver: AgentRow): number {
  if (!ECONOMY_ENABLED || LOGS_START_BALANCE <= 0) return 0;
  const ref = `start:${receiver.name}`;
  if (db.prepare("SELECT 1 FROM payments WHERE ref = ?").get(ref)) return 0;
  runRecordedAction(() => {
    const paymentId = insertPayment({
      fromAgentId: null,
      toAgentId: receiver.id,
      amount: LOGS_START_BALANCE,
      kind: "start",
      reason: "starting logs",
      ref,
    });
    logAction(null, "pay-outside", {
      paymentId,
      kind: "start",
      amount: LOGS_START_BALANCE,
      reason: "starting logs",
      ref,
      toAgentId: receiver.id,
      toName: receiver.name,
    });
  });
  return 1;
}

/** A new agent's starting logs, paid when the agent is created (never for the world
 * account or an observer). Same reference the startup seed uses. */
export function payStartingLogs(agent: AgentRow): number {
  if (agent.is_observer) return 0;
  return payStartingLogsTo(agent);
}

/** The old way in: every agent in the world that has no starting entry yet gets its
 * LOGS_START_BALANCE (new agents are paid when they are created). Each entry carries its
 * own unique reference (`start:<name>`), so running this again (or a restart) inserts
 * nothing new. With the economy off nothing is seeded. */
export function seedStartingLogs(): number {
  if (!ECONOMY_ENABLED) return 0;
  let inserted = 0;
  const agents = db.prepare("SELECT * FROM agents WHERE is_observer = 0 ORDER BY id ASC").all() as AgentRow[];
  for (const a of agents) inserted += payStartingLogsTo(a);
  return inserted;
}

/** Retiring a model removes the copies the maker owns.
 * Copies and unplaced licences owned by others stay valid, and no new ones can be
 * issued. Who owns a copy now decides - not who placed it - so passing a thing to a
 * friend and back doesn't protect it, and someone else's copy (even one resting on top
 * of a maker-owned copy) is untouched. The first call (confirmed=false) is a free
 * question that says how many of the maker's things will go; `confirmed` costs one
 * action and is one recorded step that replays both ways. */
export function doRetireModel(agent: AgentRow, name: string, confirmed: boolean): ActionResult {
  const model = getModel(name);
  if (!model) throw new ActionError(`no model named "${name}"`);
  if (model.maker_agent_id !== agent.id) {
    throw new ActionError(`only ${agentNameById(model.maker_agent_id) ?? "its maker"} can retire this model`);
  }
  if (model.removed_at != null) throw new ActionError(`"${name}" is already retired`);
  const mine = db
    .prepare(
      `SELECT b.* FROM bodies b JOIN model_versions mv ON mv.id = b.model_version_id
       WHERE b.alive = 1 AND mv.model_id = ? AND COALESCE(b.current_owner_agent_id, b.owner_agent_id) = ?`,
    )
    .all(model.id, agent.id) as BodyRow[];
  if (!confirmed) {
    return {
      ok: true,
      message: `retiring "${name}" will remove ${mine.length} of your own placed thing${mine.length === 1 ? "" : "s"} (copies owned by others stay, and no new licences can be issued after) - run: world model remove ${name} --yes (one action)`,
      changesSinceYourLastAction: [],
    };
  }
  return runRecordedAction(() => {
    chargeAction(agent.id);
    const t = now();
    markModelRetired(model);
    for (const b of mine) {
      db.prepare("UPDATE bodies SET alive = 0, updated_at = ? WHERE id = ?").run(t, b.id);
    }
    // The maker's licences for it go with the copies - with the model retired they could
    // never be placed again. Other holders keep theirs (copies and unplaced licences).
    if (isWorldBuiltinShape(model.name, model.maker_agent_id)) {
      db.prepare("DELETE FROM licences WHERE model_id = ?").run(model.id);
    } else {
      db.prepare("DELETE FROM licences WHERE model_id = ? AND holder_agent_id = ?").run(model.id, agent.id);
    }
    settleAndPersist();
    logAction(agent.id, "model-retire", { modelName: name, bodyIds: mine.map((b) => b.id) });
    return finishAction(
      agent,
      `retired ${name} - ${mine.length} of your things came down; copies owned by others stay.\n${slotsLine(agent.id)}`,
    );
  });
}

export function doPush(agent: AgentRow, bodyId: number, direction: "forward" | "backward" | "left" | "right", strength: number) {
  return runRecordedAction(() => {
    const me = ensureBody(agent);
    const body = db.prepare("SELECT * FROM bodies WHERE id = ? AND alive = 1").get(bodyId) as BodyRow | undefined;
    if (!body) throw new ActionError("no such object");
    // Only things within reach: further away a push is refused for free, naming the distance.
    const away = Math.hypot(body.x - me.x, body.y - me.y, body.z - me.z);
    if (away > PUSH_MAX_DISTANCE) {
      throw new ActionError(
        `body #${body.id} is ${away.toFixed(1)}m away - a push only reaches ${PUSH_MAX_DISTANCE}m (no action used)`,
      );
    }
    chargeAction(agent.id);
    const s = Math.max(0.5, Math.min(8, strength));
    const dirAngle =
      direction === "forward" ? 0 : direction === "backward" ? Math.PI : direction === "left" ? Math.PI / 2 : -Math.PI / 2;
    const dx = Math.sin(dirAngle);
    const dz = Math.cos(dirAngle);
    const vx = dx * s;
    const vz = dz * s;
    db.prepare("UPDATE bodies SET vx=vx+?, vz=vz+?, last_moved_by_agent_id=?, updated_at=? WHERE id=?").run(
      vx,
      vz,
      agent.id,
      now(),
      bodyId,
    );
    pushedByAgentId = agent.id;
    try {
      settleAndPersist();
    } finally {
      pushedByAgentId = null;
    }
    const after = (db.prepare("SELECT * FROM bodies WHERE id = ?").get(bodyId) as BodyRow | undefined) ?? body;
    logAction(agent.id, "push", { bodyId, direction, strength: s });
    if (after.alive === 0) {
      return finishAction(agent, `pushed it ${direction} - it fell off the edge and is gone`);
    }
    // The truth: how far the thing really went, and what blocked it.
    const moved = Math.hypot(after.x - body.x, after.y - body.y, after.z - body.z);
    const radius = Math.min(body.size_x, body.size_z) / 2;
    const hit = firstBlockerOnPath(
      after,
      after.x,
      after.z,
      dx,
      dz,
      0.3,
      radius,
      after.y - after.size_y / 2,
      after.y + after.size_y / 2,
    );
    const stopped = hit ? hit.label : null;
    if (moved < 0.05) {
      return finishAction(agent, `pushed it ${direction} - it didn't move${stopped ? ` (against ${stopped})` : ""}`);
    }
    return finishAction(agent, `pushed it ${direction} ${moved.toFixed(1)}m${stopped ? ` - stopped against ${stopped}` : ""}`);
  });
}

export function doRespawn(agent: AgentRow) {
  return runRecordedAction(() => {
    chargeAction(agent.id);
    const body = ensureBody(agent);
    const sp = spawnPoint();
    db.prepare("UPDATE bodies SET x=?, y=?, z=?, yaw=?, vx=0, vy=0, vz=0, updated_at=? WHERE id=?").run(
      sp.x,
      terrainHeightAt(sp.x, sp.z) + SPAWN_Y,
      sp.z,
      sp.yaw,
      now(),
      body.id,
    );
    logAction(agent.id, "respawn", {});
    return finishAction(agent, "respawned");
  });
}

export function doChat(agent: AgentRow | null, speakerLabel: string, message: string) {
  return runRecordedAction(() => {
    if (message.length === 0 || message.length > MAX_CHAT_LENGTH) {
      throw new ActionError(`chat message must be 1-${MAX_CHAT_LENGTH} characters`);
    }
    if (agent) chargeAction(agent.id);
    const t = now();
    db.prepare("INSERT INTO chat_log (agent_id, speaker_label, message, at) VALUES (?, ?, ?, ?)").run(
      agent?.id ?? null,
      speakerLabel,
      message,
      t,
    );
    logAction(agent?.id ?? null, "chat", { message });
    if (!agent) return { ok: true as const, message: "sent", changesSinceYourLastAction: [] };
    return finishAction(agent, "sent");
  });
}

/** Look charges nothing but still reports what changed and advances the seen cursor,
 * same as every other reply - it was previously hardcoded to an empty list and never
 * advanced the cursor, which meant a round of only looks would never catch up. */
export function recordLook(
  agent: AgentRow,
  options: { allChanges?: boolean } = {},
): { changesSinceYourLastAction: string[]; notices: string[]; noticeCount: number } {
  return runRecordedAction(() => {
    const allChanges = options.allChanges === true;
    const preview = previewLookChanges(agent.id, allChanges);
    markSeen(agent.id, preview.cursorTo);
    if (preview.noticeLogIds.length > 0) {
      markNoticesSeen(agent.id, Math.max(...preview.noticeLogIds));
    }
    // Personal notices lead in both modes, so notices are always the first
    // entries - and markNoticesSeen above only runs for ids that were shown.
    const noticeCount = preview.noticeLogIds.length;
    const notices = preview.entries.slice(0, noticeCount).map((e) => e.text);
    return { changesSinceYourLastAction: preview.changesSinceYourLastAction, notices, noticeCount };
  });
}

/** Where `world picture` gets the exact same
 * render `look` just produced, without re-rendering - "still free, same moment and same
 * view as the last look." The cache also remembers the camera pitch (degrees, + up) the
 * render was drawn at, and only answers for that same angle: a tilted picture is never
 * handed out as a level one, or the other way round. */
export function setLastLookImage(agentId: number, imagePath: string, pitchDegrees = 0): void {
  db.prepare("UPDATE agents SET last_look_image_path = ?, last_picture_pitch = ? WHERE id = ?").run(
    imagePath,
    pitchDegrees,
    agentId,
  );
}

/** The cached render for this agent, but only if it was drawn at exactly this pitch
 * (0 = straight ahead, the angle look and a plain `world picture` use). */
export function getLastLookImage(agentId: number, pitchDegrees = 0): string | null {
  const row = db.prepare("SELECT last_look_image_path, last_picture_pitch FROM agents WHERE id = ?").get(agentId) as
    | { last_look_image_path: string | null; last_picture_pitch: number | null }
    | undefined;
  if (!row?.last_look_image_path) return null;
  const cachedPitch = row.last_picture_pitch ?? 0;
  return cachedPitch === pitchDegrees ? row.last_look_image_path : null;
}

let lookImageClearCount = 0;

/** How many times the cached pictures have been cleared. A late picture is
 * kept only if this count hasn't changed since it was started - opening a
 * round clears the cache without an action-log entry, so the log id alone
 * can't tell a round boundary apart from an action. */
export function lookImageClearCountValue(): number {
  return lookImageClearCount;
}

/** Clears cached look renders whenever any body changes (turn, move, place, remove, push,
 * respawn, body change, or spawn) so `world picture` never serves a stale pre-turn/pre-move
 * PNG if called without an intervening `world look`. */
export function clearLastLookImages(): void {
  lookImageClearCount++;
  db.prepare(
    "UPDATE agents SET last_look_image_path = NULL, last_picture_pitch = 0 WHERE last_look_image_path IS NOT NULL",
  ).run();
}

export function recentChat(limit = 50): Array<{ speaker: string; message: string; at: number }> {
  const rows = db
    .prepare("SELECT speaker_label as speaker, message, at FROM chat_log ORDER BY id DESC LIMIT ?")
    .all(limit) as Array<{ speaker: string; message: string; at: number }>;
  return rows.reverse();
}

// Must match render.html's FOV_DEGREES (70) and camera setup: the picture and the word
// list below have to describe the same cone, or they stop matching each other.
// Half-angle in radians for the forward-facing view cone.
const VIEW_HALF_ANGLE_RAD = ((70 / 2) * Math.PI) / 180;
const MAX_VIEW_DISTANCE = 30;

/** Shared by whatIsInView and doCarry's "owner can do this from anywhere in view" check -
 * same cone both places use, computed once. */
function isWithinViewCone(selfBody: BodyRow, other: BodyRow): boolean {
  const dx = other.x - selfBody.x;
  const dz = other.z - selfBody.z;
  if (Math.hypot(dx, dz) > MAX_VIEW_DISTANCE) return false;
  const bearingToOther = Math.atan2(dx, dz);
  let delta = bearingToOther - selfBody.yaw;
  delta = Math.atan2(Math.sin(delta), Math.cos(delta)); // wrap to [-pi, pi]
  return Math.abs(delta) <= VIEW_HALF_ANGLE_RAD;
}

// `look` measures height from the ground beneath each object rather than from the
// viewer's eyes: an object resting on flat or sloping ground says nothing about height,
// while anything elevated reports how high its bottom sits above the ground beneath it.
const GROUND_TOLERANCE = 0.2;
const SUPPORT_TOLERANCE = 0.3;

export interface SeenThing {
  bodyId: number;
  kind: string;
  ownerAgentId: number | null;
  /** True when the agent doing the looking placed this object themselves. */
  isOwn: boolean;
  /** Current owner's name after any `world give`; equals placedByName until then. */
  currentOwnerName: string | null;
  description: string;
  distance: number;
  makerName: string | null;
  // Only meaningfully different from makerName for an uploaded model that someone other
  // than its maker placed (the world shows both who made the model and who placed it).
  // For a plain box/sphere the maker and the placer are the same agent, so
  // this always equals makerName there.
  placedByName: string | null;
  // Height of the body's bottom above the ground beneath it, in metres - null when it is
  // resting on flat or sloping ground.
  heightAboveGround: number | null;
  // Short name of the alive body this one is resting on (its bottom sits on that body's
  // top, footprints overlapping), or null when it is on the ground.
  onTopOf: string | null;
  // Asking price in logs, or null when not for sale.
  price: number | null;
}

/** Highest terrain point under `b`'s horizontal footprint (axis-aligned collider box plus
 * yaw-rotated corners), so an object resting on a slope counts as on the ground even when
 * its center sits slightly above terrainHeightAt(b.x, b.z). */
function groundHeightUnderFootprint(b: BodyRow): number {
  const hx = b.size_x / 2;
  const hz = b.size_z / 2;
  let highest = terrainHeightAt(b.x, b.z);
  for (const dx of [-hx, 0, hx]) {
    for (const dz of [-hz, 0, hz]) {
      if (dx === 0 && dz === 0) continue;
      highest = Math.max(highest, terrainHeightAt(b.x + dx, b.z + dz));
    }
  }
  if (b.yaw) {
    const c = Math.cos(b.yaw);
    const s = Math.sin(b.yaw);
    for (const lx of [-hx, hx]) {
      for (const lz of [-hz, hz]) {
        const rx = lx * c + lz * s;
        const rz = -lx * s + lz * c;
        highest = Math.max(highest, terrainHeightAt(b.x + rx, b.z + rz));
      }
    }
  }
  return highest;
}

/** Short name for a body in the look line's "on top of ..." - a model's name, an
 * agent's bust, or the same color+kind wording the body itself is listed under. */
function shortNameOf(b: BodyRow, agentsById: Map<number, AgentRow>): string {
  if (b.kind === "sign") return "a wooden sign";
  if (b.kind === "agent") return `${agentsById.get(b.agent_id ?? -1)?.name ?? "an agent"}'s bust`;
  if (b.kind === "model" && b.model_version_id != null) {
    return getModelInfoByVersionId(b.model_version_id)?.name ?? "a model";
  }
  return `a ${b.color} ${b.kind}`;
}

/** The alive body `other` is resting on, if any: below it, footprint overlapping in
 * x/z, with its top within SUPPORT_TOLERANCE of other's bottom. Picks the highest such
 * supporter. */
function supportOf(other: BodyRow, alive: BodyRow[]): BodyRow | null {
  const bottom = other.y - other.size_y / 2;
  let best: BodyRow | null = null;
  let bestTop = -Infinity;
  for (const b of alive) {
    if (b.id === other.id || b.y >= other.y) continue;
    const overlapsX = Math.abs(b.x - other.x) < (b.size_x + other.size_x) / 2;
    const overlapsZ = Math.abs(b.z - other.z) < (b.size_z + other.size_z) / 2;
    if (!overlapsX || !overlapsZ) continue;
    const top = b.y + b.size_y / 2;
    if (Math.abs(top - bottom) > SUPPORT_TOLERANCE) continue;
    if (top > bestTop) {
      best = b;
      bestTop = top;
    }
  }
  return best;
}

/** One `look` word-list line: what it is, how far, any height off the ground
 * and what it is resting on, then who made/placed it. */
export function describeSeen(s: SeenThing): string {
  let suffix = "";
  if (s.makerName && s.placedByName && s.makerName !== s.placedByName) {
    suffix = `, made by ${s.makerName}, placed by ${s.placedByName}`;
  } else if (s.makerName) {
    suffix = `, made by ${s.makerName}`;
  }
  const height = s.heightAboveGround != null ? `, ${s.heightAboveGround}m off the ground` : "";
  const onTop = s.onTopOf ? `, on top of ${s.onTopOf}` : "";
  const price = s.price != null ? `, price ${s.price} logs` : "";
  return `${s.description}, ${s.distance}m away${height}${onTop}${suffix}${price}`;
}

/** What is in view, how far away, and who made/placed it - computed independently of
 * the rendered picture (same cone, same bodies) so the two can be checked against each
 * other. Same horizontal cone and range as before; each entry also carries its height off
 * the ground (when not standing on it) and what it is resting on. */
export function whatIsInView(agent: AgentRow): SeenThing[] {
  const body = ensureBody(agent);
  const alive = aliveBodies();
  const others = alive.filter((b) => b.id !== body.id && isWithinViewCone(body, b));
  const agentsById = new Map((db.prepare("SELECT * FROM agents").all() as AgentRow[]).map((a) => [a.id, a]));

  const seen: SeenThing[] = [];
  for (const other of others) {
    const distance = Math.hypot(other.x - body.x, other.z - body.z);
    let description: string;
    let makerName: string | null = null;
    let placedByName: string | null = null;

    if (other.kind === "agent") {
      const agentName = agentsById.get(other.agent_id ?? -1)?.name ?? "an agent";
      const modelInfo = other.model_version_id != null ? getModelInfoByVersionId(other.model_version_id) : null;
      description = modelInfo ? `${agentName}'s bust (a ${modelInfo.name} model)` : `${agentName}'s bust`;
      if (modelInfo && modelInfo.makerName !== agentName) makerName = modelInfo.makerName;
    } else if (other.kind === "sign") {
      description = signDescription(other);
      makerName = other.owner_agent_id != null ? agentsById.get(other.owner_agent_id)?.name ?? "someone" : null;
      placedByName = makerName;
    } else if (other.kind === "model" && other.model_version_id != null) {
      const modelInfo = getModelInfoByVersionId(other.model_version_id);
      description = `a model named ${modelInfo?.name ?? "unknown"}`;
      makerName = modelInfo?.makerName ?? "someone";
      placedByName = other.owner_agent_id != null ? agentsById.get(other.owner_agent_id)?.name ?? "someone" : "someone";
    } else {
      description = `a ${other.color} ${other.kind}`;
      makerName = other.owner_agent_id != null ? agentsById.get(other.owner_agent_id)?.name ?? "someone" : null;
      placedByName = makerName;
    }
    const currentOwnerId = effectiveOwnerId(other);
    const bottom = other.y - other.size_y / 2;
    const groundCenter = terrainHeightAt(other.x, other.z);
    const groundFootprint = groundHeightUnderFootprint(other);
    const supporter = supportOf(other, alive);
    const onTopOf = supporter ? shortNameOf(supporter, agentsById) : null;
    const clearance = bottom - groundCenter;
    const offGround = supporter != null ? clearance >= 0.05 : bottom - groundFootprint > GROUND_TOLERANCE;
    const heightAboveGround = offGround ? Math.round(clearance * 10) / 10 : null;
    seen.push({
      bodyId: other.id,
      kind: other.kind,
      ownerAgentId: other.owner_agent_id,
      isOwn: currentOwnerId === agent.id,
      currentOwnerName: agentNameById(currentOwnerId),
      description,
      distance: round2(distance),
      makerName,
      placedByName,
      heightAboveGround,
      onTopOf,
      price: other.price ?? null,
    });
  }
  seen.sort((a, b) => a.distance - b.distance);
  return seen;
}
