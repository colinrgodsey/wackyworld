// read-only reconstruction of the world's state
// at any past step, built entirely from what part 1 recorded (src/world-state.ts's
// runRecordedAction). Nothing here writes anything - playback only reads: it never
// affects the live world, and agents can keep playing meanwhile.
import { db, type BodyRow, type AgentRow, type LicenceRow, type PaymentRow } from "./db.js";
import { LANDSCAPE_VERSION } from "./terrain.js";
import { DAYTIME_WORLD_TIME, normalizeWorldTime, timeOfDayLabel, type TimeOfDay } from "./world-time.js";

export interface ReplayMeta {
  firstStep: number; // 0 if no steps exist at all
  lastStep: number;
  rounds: Array<{
    roundId: number;
    openedAt: number;
    actionsPerAgent: number;
    firstStep: number | null;
    worldTime: number;
    timeOfDay: TimeOfDay;
  }>;
  agents: Array<{ id: number; name: string; color: string }>;
}

/** Everything the timeline needs up front: the step range, round boundaries (for
 * "marks... for rounds"), and the agent roster (for "marks... in each agent's color"). */
export function getMeta(): ReplayMeta {
  const range = db.prepare("SELECT MIN(id) as mn, MAX(id) as mx FROM action_log").get() as {
    mn: number | null;
    mx: number | null;
  };
  const roundRows = db.prepare("SELECT id, opened_at, actions_per_agent, world_time FROM rounds ORDER BY id ASC").all() as Array<{
    id: number;
    opened_at: number;
    actions_per_agent: number;
    world_time: number | null;
  }>;
  const firstStepAtOrAfter = db.prepare("SELECT MIN(id) as m FROM action_log WHERE at >= ?");
  const rounds = roundRows.map((r) => {
    const worldTime = r.world_time != null ? normalizeWorldTime(r.world_time) : DAYTIME_WORLD_TIME;
    return {
      roundId: r.id,
      openedAt: r.opened_at,
      actionsPerAgent: r.actions_per_agent,
      firstStep: (firstStepAtOrAfter.get(r.opened_at) as { m: number | null }).m,
      worldTime,
      timeOfDay: timeOfDayLabel(worldTime),
    };
  });
  const agents = db.prepare("SELECT id, name, color FROM agents WHERE is_observer = 0").all() as Array<{
    id: number;
    name: string;
    color: string;
  }>;
  return { firstStep: range.mn ?? 0, lastStep: range.mx ?? 0, rounds, agents };
}

export interface ReconstructedState {
  step: number;
  landscapeVersion: number;
  worldTime: number;
  timeOfDay: TimeOfDay;
  bodies: BodyRow[]; // every body, alive and dead, as of this step - caller filters for display
  // Every licence row as of this step (placed or in inventory) - recorded as its own
  // replay_changes kind, so licences and the swaps that move them play back with
  // everything else.
  licences: LicenceRow[];
  // The money ledger as of this step - its own
  // replay_changes kind too, so every payment plays back in order; balances are the sum
  // of these rows.
  payments: PaymentRow[];
  chat: Array<{ id: number; agent_id: number | null; speaker_label: string; message: string; channel: string; reply_to: number | null; at: number }>;
}

/** World time recorded on this step. Steps recorded before 
 * have world_time = NULL and replay as daytime (0.5), matching how they originally looked. */
function worldTimeAtStep(step: number): number {
  const row = (
    step > 0
      ? db.prepare("SELECT world_time FROM action_log WHERE id <= ? ORDER BY id DESC LIMIT 1").get(step)
      : db.prepare("SELECT world_time FROM action_log ORDER BY id ASC LIMIT 1").get()
  ) as { world_time: number | null } | undefined;
  if (!row || row.world_time == null || !Number.isFinite(row.world_time)) {
    return DAYTIME_WORLD_TIME;
  }
  return normalizeWorldTime(row.world_time);
}

function landscapeVersionAtStep(step: number): number {
  const row = (
    step > 0
      ? db.prepare("SELECT world_rules FROM action_log WHERE id <= ? ORDER BY id DESC LIMIT 1").get(step)
      : db.prepare("SELECT world_rules FROM action_log ORDER BY id ASC LIMIT 1").get()
  ) as { world_rules: string | null } | undefined;
  if (!row?.world_rules) return LANDSCAPE_VERSION;
  try {
    const rules = JSON.parse(row.world_rules) as { landscapeVersion?: unknown };
    if (typeof rules.landscapeVersion === "number" && Number.isFinite(rules.landscapeVersion)) {
      return rules.landscapeVersion;
    }
    // Recorded before landscapeVersion existed (the legacy 10m bare disc).
    return 0;
  } catch {
    return LANDSCAPE_VERSION;
  }
}

/** Rebuilds the full world (every body, alive or dead, and the chat log) exactly as it
 * stood right after `step` - from the nearest full snapshot at or before `step`
 * (never more than 200 steps back), plus every body/chat change between that snapshot
 * and `step` applied in order. step=0 means "before anything happened at all" (the
 * empty island: playing backward from the end to the start gives the empty island).
 * Also returns the landscapeVersion recorded with that step so later
 * landscape changes never alter the past. */
export function reconstructAt(step: number): ReconstructedState {
  const clamped = Math.max(0, step);
  const landscapeVersion = landscapeVersionAtStep(clamped);
  const worldTime = worldTimeAtStep(clamped);
  const timeOfDay = timeOfDayLabel(worldTime);
  if (clamped === 0) {
    return { step: 0, landscapeVersion, worldTime, timeOfDay, bodies: [], licences: [], payments: [], chat: [] };
  }

  const snapshot = db
    .prepare(
      "SELECT step, bodies_json, licences_json, payments_json FROM replay_snapshots WHERE step <= ? ORDER BY step DESC LIMIT 1",
    )
    .get(clamped) as
    | { step: number; bodies_json: string; licences_json: string | null; payments_json: string | null }
    | undefined;

  const bodiesById = new Map<number, BodyRow>();
  const licencesById = new Map<number, LicenceRow>();
  const paymentsById = new Map<number, PaymentRow>();
  const snapshotStep = snapshot?.step ?? 0;
  if (snapshot) {
    for (const b of JSON.parse(snapshot.bodies_json) as BodyRow[]) bodiesById.set(b.id, b);
    if (snapshot.licences_json) {
      for (const l of JSON.parse(snapshot.licences_json) as LicenceRow[]) licencesById.set(l.id, l);
    }
    if (snapshot.payments_json) {
      for (const p of JSON.parse(snapshot.payments_json) as PaymentRow[]) paymentsById.set(p.id, p);
    }
  }

  const applyLicenceChanges = (fromExclusive: number, toInclusive: number) => {
    const rows = db
      .prepare("SELECT entity_id, after FROM replay_changes WHERE kind = 'licence' AND step > ? AND step <= ? ORDER BY step ASC, id ASC")
      .all(fromExclusive, toInclusive) as Array<{ entity_id: number; after: string }>;
    for (const c of rows) {
      if (c.after === "null") licencesById.delete(c.entity_id);
      else licencesById.set(c.entity_id, JSON.parse(c.after) as LicenceRow);
    }
  };
  // A snapshot from before licences existed has no licence rows in it: rebuild them from
  // the recorded licence changes walking up to that step (old recordings simply have
  // none, and an empty list is exactly what they should show).
  if (snapshot && !snapshot.licences_json) applyLicenceChanges(0, snapshotStep);
  applyLicenceChanges(snapshotStep, clamped);

  // The ledger the same way: an old snapshot (payments_json NULL) is rebuilt from the
  // recorded payment changes walking up to it - an old recording simply has none.
  const applyPaymentChanges = (fromExclusive: number, toInclusive: number) => {
    const rows = db
      .prepare("SELECT entity_id, after FROM replay_changes WHERE kind = 'payment' AND step > ? AND step <= ? ORDER BY step ASC, id ASC")
      .all(fromExclusive, toInclusive) as Array<{ entity_id: number; after: string }>;
    for (const c of rows) {
      if (c.after === "null") paymentsById.delete(c.entity_id);
      else paymentsById.set(c.entity_id, JSON.parse(c.after) as PaymentRow);
    }
  };
  if (snapshot && !snapshot.payments_json) applyPaymentChanges(0, snapshotStep);
  applyPaymentChanges(snapshotStep, clamped);

  const bodyChanges = db
    .prepare("SELECT entity_id, after FROM replay_changes WHERE kind = 'body' AND step > ? AND step <= ? ORDER BY step ASC, id ASC")
    .all(snapshotStep, clamped) as Array<{ entity_id: number; after: string }>;
  for (const c of bodyChanges) bodiesById.set(c.entity_id, JSON.parse(c.after) as BodyRow);

  const chatRows = db
    .prepare("SELECT after FROM replay_changes WHERE kind = 'chat' AND step <= ? ORDER BY step ASC, id ASC")
    .all(clamped) as Array<{ after: string }>;

  return {
    step: clamped,
    landscapeVersion,
    worldTime,
    timeOfDay,
    bodies: Array.from(bodiesById.values()),
    licences: Array.from(licencesById.values()),
    payments: Array.from(paymentsById.values()),
    chat: chatRows.map((r) => JSON.parse(r.after)),
  };
}

export interface StepMark {
  step: number;
  at: number;
  agentId: number | null;
  agentName: string | null;
  agentColor: string | null;
  verb: string;
}

/** Step metadata for the timeline's marks - "who acted, in each agent's color" - and for
 * driving step-by-step playback (one row per real action, in order). */
export function listSteps(fromStep: number, toStep: number): StepMark[] {
  return db
    .prepare(
      `SELECT al.id as step, al.at as at, al.agent_id as agentId, a.name as agentName, a.color as agentColor, al.verb as verb
       FROM action_log al LEFT JOIN agents a ON a.id = al.agent_id
       WHERE al.id BETWEEN ? AND ?
       ORDER BY al.id ASC`,
    )
    .all(fromStep, toStep) as StepMark[];
}

export interface PathPointOut {
  tMs: number;
  x: number;
  y: number;
  z: number;
}

/** Every moving body's sampled path for one step, keyed by body id - what the viewer
 * animates through instead of just jumping straight to the end state (a body glides
 * instead of jumping). Omitted entirely for a body that didn't move that step. */
export function pathsForStep(step: number): Record<number, PathPointOut[]> {
  const rows = db
    .prepare("SELECT body_id, t_ms, x, y, z FROM replay_paths WHERE step = ? ORDER BY body_id ASC, seq ASC")
    .all(step) as Array<{ body_id: number; t_ms: number; x: number; y: number; z: number }>;
  const out: Record<number, PathPointOut[]> = {};
  for (const r of rows) {
    (out[r.body_id] ??= []).push({ tMs: r.t_ms, x: r.x, y: r.y, z: r.z });
  }
  return out;
}

export interface BodyHistoryEntry {
  step: number;
  at: number;
  agentId: number | null;
  agentName: string | null;
  verb: string;
  before: Partial<BodyRow> | null;
  after: Partial<BodyRow>;
}

/** "Clicking an object shows its history: who made it, who moved it and when, with a
 * jump to each." The first entry (before=null) is the body's creation - "who made it";
 * every later entry is a move/recolor/resize/model-change/removal, each already
 * carrying its own step to jump to. */
export function bodyHistory(bodyId: number): BodyHistoryEntry[] {
  const rows = db
    .prepare(
      `SELECT rc.step as step, al.at as at, al.agent_id as agentId, a.name as agentName, al.verb as verb,
              rc.before as before, rc.after as after
       FROM replay_changes rc
       JOIN action_log al ON al.id = rc.step
       LEFT JOIN agents a ON a.id = al.agent_id
       WHERE rc.kind = 'body' AND rc.entity_id = ?
       ORDER BY rc.step ASC`,
    )
    .all(bodyId) as Array<{ step: number; at: number; agentId: number | null; agentName: string | null; verb: string; before: string | null; after: string }>;
  return rows.map((r) => ({
    step: r.step,
    at: r.at,
    agentId: r.agentId,
    agentName: r.agentName,
    verb: r.verb,
    before: r.before ? JSON.parse(r.before) : null,
    after: JSON.parse(r.after),
  }));
}
