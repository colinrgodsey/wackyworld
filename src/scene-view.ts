// The one place a raw `bodies` row (live or reconstructed from the past) turns into what
// web/scene.js actually renders. Used by both /api/scene (the live world) and
// /api/replay/state (a past step), so the viewer's scene-building code never needs to
// know or care which one it's looking at.
import { db, type AgentRow, type BodyRow } from "./db.js";
import { getModelInfoByVersionId, type ModelLightSpec } from "./models.js";
import type { BuiltinShapeName } from "./builtin-shapes.js";

export interface SceneBodyView {
  id: number;
  kind: string;
  agentId: number | null;
  agentName: string | null;
  bustModel: string | null;
  ownerName: string | null;
  modelGlbUrl: string | null;
  modelName: string | null;
  modelMakerName: string | null;
  shape: BuiltinShapeName | null;
  builtIn: boolean;
  light: ModelLightSpec | null;
  motion: Array<{ where: string; motion: unknown }> | null;
  x: number;
  y: number;
  z: number;
  yaw: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  color: string;
  signText: string;
}

export function bodyToSceneView(b: BodyRow, agentsById: Map<number, AgentRow>): SceneBodyView {
  const modelInfo = b.model_version_id != null ? getModelInfoByVersionId(b.model_version_id) : null;
  return {
    id: b.id,
    kind: b.kind,
    agentId: b.agent_id,
    agentName: b.agent_id != null ? agentsById.get(b.agent_id)?.name ?? null : null,
    bustModel: b.agent_id != null ? agentsById.get(b.agent_id)?.bust_model ?? null : null,
    ownerName: b.owner_agent_id != null ? agentsById.get(b.owner_agent_id)?.name ?? null : null,
    modelGlbUrl: modelInfo ? `/uploaded-models/${modelInfo.glbPath}` : null,
    modelName: modelInfo?.name ?? null,
    modelMakerName: modelInfo?.makerName ?? null,
    shape: modelInfo?.shape ?? null,
    builtIn: modelInfo?.builtIn ?? false,
    light: modelInfo?.light ?? null,
    motion: modelInfo?.motion ?? null,
    x: b.x,
    y: b.y,
    z: b.z,
    yaw: b.yaw,
    sizeX: b.size_x,
    sizeY: b.size_y,
    sizeZ: b.size_z,
    color: b.color,
    signText: b.sign_text ?? "",
  };
}

export function allAgentsById(): Map<number, AgentRow> {
  // observers (and the world's own ledger account, which is marked is_observer) are not
  // agents in the world: they never own a body, so they stay out of the viewer's list too
  const agents = db.prepare("SELECT * FROM agents WHERE is_observer = 0").all() as AgentRow[];
  return new Map(agents.map((a) => [a.id, a]));
}
