import { db, READONLY, worldAccountId, type ModelRow, type ModelVersionRow } from "./db.js";
import { BUILTIN_SHAPE_MODEL_NAMES, WORLD_ACCOUNT_NAME } from "./config.js";

export const BUILTIN_SHAPE_NAMES = ["box", "ball", "cylinder", "cone", "capsule"] as const;
export type BuiltinShapeName = (typeof BUILTIN_SHAPE_NAMES)[number];

export interface BuiltinShapeSpec {
  name: BuiltinShapeName;
  naturalSize: { x: number; y: number; z: number };
}

export const BUILTIN_SHAPE_SPECS: Record<BuiltinShapeName, BuiltinShapeSpec> = {
  box: { name: "box", naturalSize: { x: 1, y: 1, z: 1 } },
  ball: { name: "ball", naturalSize: { x: 1, y: 1, z: 1 } },
  cylinder: { name: "cylinder", naturalSize: { x: 1, y: 1, z: 1 } },
  cone: { name: "cone", naturalSize: { x: 1, y: 1, z: 1 } },
  capsule: { name: "capsule", naturalSize: { x: 0.8, y: 1.8, z: 0.8 } },
};

export function normalizeBuiltinShapeName(raw: string): BuiltinShapeName | null {
  const value = String(raw || "").trim().toLowerCase();
  if (value === "sphere") return "ball";
  return (BUILTIN_SHAPE_NAMES as readonly string[]).includes(value) ? (value as BuiltinShapeName) : null;
}

export function builtinModelName(shape: BuiltinShapeName): string {
  return `builtin-${shape}`;
}

export function normalizeBuiltinShapeSize(
  shape: BuiltinShapeName,
  size: { x: number; y: number; z: number },
): { x: number; y: number; z: number } {
  if (shape === "ball") {
    const diameter = Math.max(size.x, size.y, size.z);
    return { x: diameter, y: diameter, z: diameter };
  }
  if (shape === "cylinder" || shape === "cone" || shape === "capsule") {
    const width = Math.max(size.x, size.z);
    return { x: width, y: size.y, z: width };
  }
  return size;
}

export function builtinShapeFromModelName(name: string): BuiltinShapeName | null {
  const match = /^builtin-(box|ball|cylinder|cone|capsule)$/.exec(name);
  return match ? (match[1] as BuiltinShapeName) : null;
}

export function isWorldBuiltinShape(name: string, makerAgentId: number): boolean {
  if (!builtinShapeFromModelName(name)) return false;
  const world = db.prepare("SELECT id FROM agents WHERE name = ?").get(WORLD_ACCOUNT_NAME) as { id: number } | undefined;
  return world?.id === makerAgentId;
}

export function isWorldBuiltinShapeById(modelId: number): boolean {
  const model = db.prepare("SELECT name, maker_agent_id FROM models WHERE id = ?").get(modelId) as { name: string; maker_agent_id: number } | undefined;
  return model ? isWorldBuiltinShape(model.name, model.maker_agent_id) : false;
}

export function ensureBuiltinShapes(): void {
  if (READONLY) return;
  const makerAgentId = worldAccountId();
  const t = Date.now();
  for (const name of BUILTIN_SHAPE_NAMES) {
    const modelName = builtinModelName(name);
    let model = db.prepare("SELECT * FROM models WHERE name = ?").get(modelName) as ModelRow | undefined;
    if (!model) {
      const info = db.prepare("INSERT INTO models (name, maker_agent_id, created_at) VALUES (?, ?, ?)").run(modelName, makerAgentId, t);
      model = db.prepare("SELECT * FROM models WHERE id = ?").get(info.lastInsertRowid) as ModelRow;
    }
    if (model.maker_agent_id !== makerAgentId) continue;
    const existing = db.prepare("SELECT id FROM model_versions WHERE model_id = ? ORDER BY version DESC LIMIT 1").get(model.id) as { id: number } | undefined;
    if (existing) continue;
    const size = BUILTIN_SHAPE_SPECS[name].naturalSize;
    db.prepare(
      `INSERT INTO model_versions
         (model_id, version, glb_path, triangle_count, size_bytes, natural_size_x, natural_size_y, natural_size_z, created_at)
       VALUES (?, 1, ?, 0, 0, ?, ?, ?, ?)`,
    ).run(model.id, `builtin/${name}.glb`, size.x, size.y, size.z, t);
  }
  // Only the world's five exact shape designs are licence-free.
  const placeholders = BUILTIN_SHAPE_MODEL_NAMES.map(() => "?").join(",");
  db.prepare(`DELETE FROM licences WHERE model_id IN (SELECT id FROM models WHERE maker_agent_id = ? AND name IN (${placeholders}))`).run(makerAgentId, ...BUILTIN_SHAPE_MODEL_NAMES);
}

ensureBuiltinShapes();

export function getBuiltinShapeModel(shape: BuiltinShapeName): { model: ModelRow; version: ModelVersionRow } | null {
  const model = db.prepare("SELECT * FROM models WHERE name = ?").get(builtinModelName(shape)) as ModelRow | undefined;
  if (!model || model.maker_agent_id !== worldAccountId() || model.removed_at != null) return null;
  const version = db.prepare("SELECT * FROM model_versions WHERE model_id = ? ORDER BY version DESC LIMIT 1").get(model.id) as ModelVersionRow | undefined;
  return version ? { model, version } : null;
}

export function resolveBuiltinShapeModel(name: string): { model: ModelRow; version: ModelVersionRow; shape: BuiltinShapeName } | null {
  const direct = normalizeBuiltinShapeName(name);
  if (direct) {
    const existing = db.prepare("SELECT id FROM models WHERE name = ?").get(name) as { id: number } | undefined;
    if (!existing) {
      const resolved = getBuiltinShapeModel(direct);
      if (resolved) return { ...resolved, shape: direct };
    }
  }
  const fromModel = builtinShapeFromModelName(name);
  if (!fromModel) return null;
  const resolved = getBuiltinShapeModel(fromModel);
  return resolved ? { ...resolved, shape: fromModel } : null;
}
