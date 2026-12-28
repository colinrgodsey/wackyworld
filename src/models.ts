// Agents' own uploaded models: validating,
// storing, listing and removing GLB uploads. Placing/carrying a model into the world
// itself is a world action and lives in world-state.ts, which calls getModelVersion
// here to resolve a name to the specific version a body should be placed with.
import fs from "node:fs";
import path from "node:path";
import { db, READONLY, type AgentRow, type ModelRow, type ModelVersionRow } from "./db.js";
import { validateGlb, ModelValidationError, glbFingerprint, describeGlbDifference, motionDeclarations, validateMotionSpec } from "./glb-validate.js";
import { builtinShapeFromModelName, isWorldBuiltinShape, resolveBuiltinShapeModel, type BuiltinShapeName } from "./builtin-shapes.js";
import {
  MODELS_DIR,
  MODEL_MAX_BYTES,
  MODEL_MAX_PER_AGENT,
  MODEL_MAX_VERSIONS_PER_DESIGN,
  MODEL_MAX_BYTES_PER_AGENT,
  MODEL_MAX_TEXTURE_PX,
  MODEL_MAX_TRIANGLES,
  MODEL_LIGHT_DEFAULT_COLOR,
  MODEL_LIGHT_DEFAULT_STRENGTH,
  MODEL_LIGHT_DEFAULT_REACH,
  MODEL_LIGHT_MAX_STRENGTH,
  MODEL_LIGHT_MAX_REACH,
} from "./config.js";

export class ModelError extends Error {}

export interface ModelLightSpec {
  color: string;
  strength: number;
  reach: number;
}

export interface ModelLightInput {
  color?: unknown;
  strength?: unknown;
  reach?: unknown;
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/;

function normalizeHexColor(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (s.length === 4) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  return s;
}

/** Validates an optional light spec on a model version upload. Returns null when no
 * light fields were supplied; throws ModelError on invalid color, strength, or reach. */
export function validateModelLight(input?: ModelLightInput | null): ModelLightSpec | null {
  if (!input) return null;
  const hasColor = input.color != null && input.color !== "";
  const hasStrength = input.strength != null && input.strength !== "";
  const hasReach = input.reach != null && input.reach !== "";
  if (!hasColor && !hasStrength && !hasReach) return null;

  let color = MODEL_LIGHT_DEFAULT_COLOR;
  if (hasColor) {
    if (typeof input.color !== "string" || !HEX_COLOR_RE.test(input.color.trim())) {
      throw new ModelError("light color must be a hex code like #ffba66");
    }
    color = normalizeHexColor(input.color);
  }

  let strength = MODEL_LIGHT_DEFAULT_STRENGTH;
  if (hasStrength) {
    const n = Number(input.strength);
    if (!Number.isFinite(n) || n <= 0 || n > MODEL_LIGHT_MAX_STRENGTH) {
      throw new ModelError(`light strength must be >0 and <=${MODEL_LIGHT_MAX_STRENGTH}`);
    }
    strength = Math.round(n * 100) / 100;
  }

  let reach = MODEL_LIGHT_DEFAULT_REACH;
  if (hasReach) {
    const n = Number(input.reach);
    if (!Number.isFinite(n) || n <= 0 || n > MODEL_LIGHT_MAX_REACH) {
      throw new ModelError(`light reach must be >0 and <=${MODEL_LIGHT_MAX_REACH}m`);
    }
    reach = Math.round(n * 100) / 100;
  }

  return { color, strength, reach };
}

export function rowToModelLight(row: {
  light_color: string | null;
  light_strength: number | null;
  light_reach: number | null;
}): ModelLightSpec | null {
  if (!row.light_color || row.light_strength == null || row.light_reach == null) return null;
  return { color: row.light_color, strength: row.light_strength, reach: row.light_reach };
}

const BACKFILL_LIGHTS_MIGRATION = "backfill-existing-lights-v1";

/** Default lights for existing lanterns, campfires/bonfires, and the beacon when upgrading
 * a database from before day/night existed. */
export function defaultLightForExistingModelName(name: string): ModelLightSpec | null {
  const n = name.toLowerCase();
  if (n === "island-beacon" || n.includes("beacon")) {
    return { color: "#ffe082", strength: 3.4, reach: 26 };
  }
  if (n === "beach-bonfire" || n.includes("bonfire")) {
    return { color: "#ff7830", strength: 2.6, reach: 16 };
  }
  if (n.includes("campfire")) {
    return { color: "#ff7e38", strength: 2.4, reach: 15 };
  }
  if (n === "pond-lantern" || n.includes("lantern")) {
    return { color: "#ffba66", strength: 1.8, reach: 12 };
  }
  return null;
}

/** One-time backfill for pre-existing lanterns, campfires, and the beacon in an upgraded
 * database. Guarded by world_migrations so a maker who later uploads a new version
 * without a light keeps it unlit. */
export function backfillExistingModelLights(force = false): number {
  if (READONLY) return 0;
  if (!force) {
    const done = db.prepare("SELECT 1 FROM world_migrations WHERE name = ?").get(BACKFILL_LIGHTS_MIGRATION);
    if (done) return 0;
  }
  return db.transaction(() => {
    const models = db.prepare("SELECT id, name FROM models").all() as Array<{ id: number; name: string }>;
    const upd = db.prepare(
      `UPDATE model_versions
       SET light_color = ?, light_strength = ?, light_reach = ?
       WHERE model_id = ? AND light_color IS NULL`,
    );
    let updated = 0;
    for (const m of models) {
      const spec = defaultLightForExistingModelName(m.name);
      if (!spec) continue;
      const info = upd.run(spec.color, spec.strength, spec.reach, m.id);
      updated += info.changes;
    }
    db.prepare("INSERT OR REPLACE INTO world_migrations (name, applied_at) VALUES (?, ?)").run(
      BACKFILL_LIGHTS_MIGRATION,
      now(),
    );
    return updated;
  })();
}

// Run once when the server/module opens an existing database.
backfillExistingModelLights();

function now() {
  return Date.now();
}

const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

export function getModel(name: string): ModelRow | null {
  return (db.prepare("SELECT * FROM models WHERE name = ?").get(name) as ModelRow | undefined) ?? null;
}

export function getLatestVersion(modelId: number): ModelVersionRow {
  return db
    .prepare("SELECT * FROM model_versions WHERE model_id = ? ORDER BY version DESC LIMIT 1")
    .get(modelId) as ModelVersionRow;
}

export function getModelVersionById(id: number): ModelVersionRow | null {
  return (db.prepare("SELECT * FROM model_versions WHERE id = ?").get(id) as ModelVersionRow | undefined) ?? null;
}

function modelLightColumns(alias = "mv"): string {
  const columns = db.prepare("PRAGMA table_info(model_versions)").all() as Array<{ name: string }>;
  const present = columns.some((c) => c.name === "light_color");
  return present
    ? `${alias}.light_color as light_color, ${alias}.light_strength as light_strength, ${alias}.light_reach as light_reach`
    : "NULL AS light_color, NULL AS light_strength, NULL AS light_reach";
}

/** Who made the model a given placed body (or agent body) is using - for "the world
 * shows both who made the model and who placed it." Also returns any attached light. */
function modelMotionColumn(alias = "mv"): string {
  const columns = db.prepare("PRAGMA table_info(model_versions)").all() as Array<{ name: string }>;
  return columns.some((c) => c.name === "motion_json") ? `${alias}.motion_json as motionJson` : "NULL AS motionJson";
}

export function getModelInfoByVersionId(
  versionId: number,
): { name: string; makerName: string; glbPath: string; light: ModelLightSpec | null; motion: Array<{ where: string; motion: unknown }> | null; shape: BuiltinShapeName | null; builtIn: boolean } | null {
  const row = db
    .prepare(
      `SELECT m.name as name, m.maker_agent_id as makerAgentId, a.name as makerName, mv.glb_path as glbPath, ${modelMotionColumn()},
              ${modelLightColumns()}
       FROM model_versions mv JOIN models m ON m.id = mv.model_id JOIN agents a ON a.id = m.maker_agent_id
       WHERE mv.id = ?`,
    )
    .get(versionId) as
    | {
        name: string;
        makerAgentId: number;
        makerName: string;
        glbPath: string;
        motionJson: string | null;
        light_color: string | null;
        light_strength: number | null;
        light_reach: number | null;
      }
    | undefined;
  if (!row) return null;
  let motion: Array<{ where: string; motion: unknown }> | null = null;
  if (row.motionJson) {
    try { motion = JSON.parse(row.motionJson); } catch { motion = null; }
  }
  const shape = isWorldBuiltinShape(row.name, row.makerAgentId) ? builtinShapeFromModelName(row.name) : null;
  return {
    name: row.name,
    makerName: row.makerName,
    glbPath: row.glbPath,
    light: rowToModelLight(row),
    motion,
    shape,
    builtIn: shape != null,
  };
}

/** Resolves a model name to the version an agent should be placed/body'd with right
 * now - always the latest version at the moment of placement (a later re-upload
 * never changes what's already placed, but a NEW placement always uses what's current).
 * Refuses a removed model for a NEW placement - removal only stops future use, it
 * doesn't erase the model (see removeModel). */
export function resolveModelForPlacement(name: string, allowRemoved = false): { model: ModelRow; version: ModelVersionRow; shape: BuiltinShapeName | null; builtIn: boolean } {
  const builtin = resolveBuiltinShapeModel(name);
  if (builtin) return { model: builtin.model, version: builtin.version, shape: builtin.shape, builtIn: true };
  const model = getModel(name);
  if (!model) throw new ModelError(`no model named "${name}"`);
  if (!allowRemoved && model.removed_at != null) throw new ModelError(`"${name}" was removed by its maker and can't be placed`);
  return { model, version: getLatestVersion(model.id), shape: null, builtIn: false };
}

export function isModelPlaced(modelId: number): boolean {
  const { c } = db
    .prepare(
      `SELECT COUNT(*) as c FROM bodies
       WHERE alive = 1 AND model_version_id IN (SELECT id FROM model_versions WHERE model_id = ?)`,
    )
    .get(modelId) as { c: number };
  return c > 0;
}

/** Validates and stores a GLB upload. A bad file throws ModelError/ModelValidationError
 * and changes nothing - validation happens entirely in memory before any DB row or disk
 * file is written. */
export function addModel(
  agent: AgentRow,
  name: string,
  glb: Buffer,
  lightInput?: ModelLightInput | null,
): { model: ModelRow; version: ModelVersionRow; parts: string[]; light: ModelLightSpec | null } {
  if (!NAME_RE.test(name)) {
    throw new ModelError("model names are lowercase letters, digits, hyphens, starting with a letter, max 32 chars");
  }

  if (name.startsWith("builtin-")) throw new ModelError("model names starting with builtin- are reserved for the world's built-in shapes");
  const existing = getModel(name);
  if (existing && existing.maker_agent_id !== agent.id) {
    throw new ModelError(`"${name}" is already someone else's model name - names belong to their maker`);
  }
  if (!existing) {
    // Retired (soft-deleted) models no longer count towards the 40: retiring frees a
    // place among the maker's models.
    const count = (
      db.prepare("SELECT COUNT(*) as c FROM models WHERE maker_agent_id = ? AND removed_at IS NULL").get(agent.id) as {
        c: number;
      }
    ).c;
    if (count >= MODEL_MAX_PER_AGENT) {
      throw new ModelError(`you already have ${count} models (limit ${MODEL_MAX_PER_AGENT})`);
    }
  }

  // Upload limits: versions per design and the total bytes one agent's uploads take.
  // Old versions are never removed (standing copies still use them), so these caps are
  // what stops a stream of uploads filling the disk.
  if (existing) {
    const versions = (
      db.prepare("SELECT COUNT(*) as c FROM model_versions WHERE model_id = ?").get(existing.id) as { c: number }
    ).c;
    if (versions >= MODEL_MAX_VERSIONS_PER_DESIGN) {
      throw new ModelError(
        `"${name}" already has ${versions} versions (limit ${MODEL_MAX_VERSIONS_PER_DESIGN}) - old versions are kept so standing copies keep working`,
      );
    }
  }
  const usedBytes = (
    db
      .prepare(
        `SELECT COALESCE(SUM(mv.size_bytes), 0) as b FROM model_versions mv
         JOIN models m ON m.id = mv.model_id WHERE m.maker_agent_id = ?`,
      )
      .get(agent.id) as { b: number }
  ).b;
  if (usedBytes + glb.length > MODEL_MAX_BYTES_PER_AGENT) {
    const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(1)}MB`;
    throw new ModelError(
      `your uploads already take ${mb(usedBytes)} (limit ${mb(MODEL_MAX_BYTES_PER_AGENT)}) and this file is ${mb(glb.length)}`,
    );
  }

  // Validate light and GLB fully before touching the DB or the filesystem - "a bad file
  // is refused with a reason and changes nothing.
  const light = validateModelLight(lightInput);
  const validated = validateGlb(glb, MODEL_MAX_BYTES, MODEL_MAX_TRIANGLES, MODEL_MAX_TEXTURE_PX);

  return db.transaction(() => {
    const model =
      existing ??
      (() => {
        const info = db
          .prepare("INSERT INTO models (name, maker_agent_id, created_at) VALUES (?, ?, ?)")
          .run(name, agent.id, now());
        return db.prepare("SELECT * FROM models WHERE id = ?").get(info.lastInsertRowid) as ModelRow;
      })();
    if (existing?.removed_at != null) {
      // The maker re-uploading un-removes it - removal only stopped new placements, it
      // never deleted the model, so there's nothing stopping its own maker from putting
      // it back into active use.
      db.prepare("UPDATE models SET removed_at = NULL WHERE id = ?").run(model.id);
    }

    const prevVersion = existing ? getLatestVersion(model.id) : null;
    const version = (prevVersion?.version ?? 0) + 1;
    const t = now();
    fs.mkdirSync(MODELS_DIR, { recursive: true });
    const fileName = `${model.id}-v${version}.glb`;
    fs.writeFileSync(path.join(MODELS_DIR, fileName), glb);

    const info = db
      .prepare(
        `INSERT INTO model_versions
           (model_id, version, glb_path, triangle_count, size_bytes, natural_size_x, natural_size_y, natural_size_z,
            light_color, light_strength, light_reach, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        model.id,
        version,
        fileName,
        validated.triangleCount,
        glb.length,
        validated.naturalSize.x,
        validated.naturalSize.y,
        validated.naturalSize.z,
        light?.color ?? null,
        light?.strength ?? null,
        light?.reach ?? null,
        t,
      );
    const versionRow = db.prepare("SELECT * FROM model_versions WHERE id = ?").get(info.lastInsertRowid) as ModelVersionRow;
    // Not persisted (the reply is where this matters - it states the size and lists the
    // parts so a stray backdrop is easy to notice); model_versions
    // already keeps the size (natural_size_x/y/z, triangle_count) for later reference.
    return { model, version: versionRow, parts: validated.parts, light };
  })();
}

/** Active (non-removed) models only - a removed one is hidden from the catalog but its
 * rows and files stay for replay to resolve past placements (see removeModel). */
export function listModels(): Array<{
  name: string;
  makerName: string;
  version: number;
  triangleCount: number;
  placedCount: number;
  light: ModelLightSpec | null;
  licencePrice: number | null;
}> {
  const rows = db
    .prepare(
      `SELECT m.name as name, m.maker_agent_id as makerAgentId, a.name as makerName, mv.version as version, mv.triangle_count as triangleCount,
              ${modelLightColumns()}, m.licence_price as licencePrice
       FROM models m
       JOIN agents a ON a.id = m.maker_agent_id
       JOIN model_versions mv ON mv.id = (SELECT id FROM model_versions WHERE model_id = m.id ORDER BY version DESC LIMIT 1)
       WHERE m.removed_at IS NULL
       ORDER BY m.name ASC`,
    )
    .all() as Array<{
    name: string;
    makerAgentId: number;
    makerName: string;
    version: number;
    triangleCount: number;
    light_color: string | null;
    light_strength: number | null;
    light_reach: number | null;
    licencePrice: number | null;
  }>;
  return rows.filter((r) => !isWorldBuiltinShape(r.name, r.makerAgentId)).map((r) => ({
    name: r.name,
    makerName: r.makerName,
    version: r.version,
    triangleCount: r.triangleCount,
    light: rowToModelLight(r),
    licencePrice: r.licencePrice ?? null,
    placedCount: (
      db
        .prepare(
          `SELECT COUNT(*) as c FROM bodies b JOIN model_versions mv ON mv.id = b.model_version_id
           WHERE b.alive = 1 AND mv.model_id = (SELECT id FROM models WHERE name = ?)`,
        )
        .get(r.name) as { c: number }
    ).c,
  }));
}

/** Marks a model retired in the catalog. The body removal, licence cleanup and physics
 * settle live in world-state.ts's doRetireModel, in one recorded transaction - this is
 * just the flag. Still a SOFT delete: the model_versions rows, their
 * .glb files and every body that ever used one (even a dead one) stay untouched, because
 * replay needs to resolve every past place-model/body action. */
export function markModelRetired(model: ModelRow): void {
  db.prepare("UPDATE models SET removed_at = ? WHERE id = ?").run(now(), model.id);
}

export { ModelValidationError };
/** `world model motion`: the maker uploads the same design with only motion
 * settings added or changed. The file must be identical to the latest version
 * apart from `extras.motion` - parts, names, shapes, positions, colours,
 * materials, pictures and light all have to match. The motion is stored
 * beside the version (motion_json); the old GLB file is never touched, so
 * standing copies move in the viewer while place, owner, licence, price and
 * collisions stay exactly as they are. Free, maker only, not for retired
 * designs. `--clear` (clearMotion) takes the motion off again. */
export function addMotion(
  agent: AgentRow,
  name: string,
  glb: Buffer,
): { model: ModelRow; version: ModelVersionRow; declarations: Array<{ where: string; motion: unknown }>; updatedVersions: number[]; unmatchedVersions: number[] } {
  if (name.startsWith("builtin-")) throw new ModelError("model names starting with builtin- are reserved for the world's built-in shapes");
  const model = getModel(name);
  if (!model) throw new ModelError(`no such model: "${name}" - upload it first with world model add`);
  if (model.maker_agent_id !== agent.id) throw new ModelError(`"${name}" is someone else's model - only its maker can add motion to it`);
  if (model.removed_at != null) throw new ModelError(`"${name}" is retired - no new motion for retired designs`);
  validateGlb(glb, MODEL_MAX_BYTES, MODEL_MAX_TRIANGLES, MODEL_MAX_TEXTURE_PX);
  const declarations = motionDeclarations(glb);
  if (declarations.length === 0) throw new ModelError("no motion found in that file - add an extras.motion setting to a part first");
  for (const d of declarations) validateMotionSpec(d.motion, d.where);
  const fingerprint = glbFingerprint(glb);
  const allVersions = db.prepare("SELECT * FROM model_versions WHERE model_id = ? ORDER BY version").all(model.id) as ModelVersionRow[];
  if (allVersions.length === 0) throw new ModelError(`"${name}" has no version yet`);
  const updated: number[] = [];
  const unmatched: number[] = [];
  for (const version of allVersions) {
    const oldPath = path.join(MODELS_DIR, version.glb_path);
    const oldBuf = fs.readFileSync(oldPath);
    if (glbFingerprint(oldBuf) === fingerprint) {
      db.prepare("UPDATE model_versions SET motion_json = ? WHERE id = ?").run(JSON.stringify(declarations), version.id);
      updated.push(version.version);
    } else {
      unmatched.push(version.version);
    }
  }
  if (updated.length === 0) {
    throw new ModelError(
      `that file is not the same design with only motion changed - ${describeGlbDifference(fs.readFileSync(path.join(MODELS_DIR, allVersions[allVersions.length - 1].glb_path)), glb)}`,
    );
  }
  const latest = allVersions[allVersions.length - 1];
  return { model, version: latest, declarations, updatedVersions: updated, unmatchedVersions: unmatched };
}

/** Takes the motion off a design again (`world model motion --clear`). */
export function clearMotion(agent: AgentRow, name: string): { model: ModelRow; version: ModelVersionRow } {
  const model = getModel(name);
  if (!model) throw new ModelError(`no such model: "${name}"`);
  if (model.maker_agent_id !== agent.id) throw new ModelError(`"${name}" is someone else's model - only its maker can change its motion`);
  if (model.removed_at != null) throw new ModelError(`"${name}" is retired`);
  const versions = db.prepare("SELECT * FROM model_versions WHERE model_id = ? ORDER BY version").all(model.id) as ModelVersionRow[];
  if (versions.length === 0) throw new ModelError(`"${name}" has no version yet`);
  db.prepare("UPDATE model_versions SET motion_json = NULL WHERE model_id = ?").run(model.id);
  return { model, version: versions[versions.length - 1] };
}
