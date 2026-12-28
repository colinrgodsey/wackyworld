// Design catalog pictures metadata, retired-design filtering, closest-name suggestions,
// pagination for `--for-sale`, and on-disk cache keys.
// Pure read-only queries against SQLite: never mutates the world and never charges an action.
import crypto from "node:crypto";
import path from "node:path";
import { db } from "./db.js";
import { RENDERS_DIR } from "./config.js";
import { rowToModelLight, type ModelLightSpec } from "./models.js";
import { builtinShapeFromModelName, isWorldBuiltinShape, type BuiltinShapeName } from "./builtin-shapes.js";

export const DESIGN_FOR_SALE_PAGE_SIZE = 12;

export const BUILTIN_SIGN_SIZE = { x: 2.4, y: 1.8, z: 0.25 };
export const BUILTIN_SIGN_COLOR = "#8a5a2b";

export interface DesignInfo {
  kind: "model" | "sign" | "shape";
  shapeKind?: BuiltinShapeName;
  color?: string;
  modelId: number | null;
  name: string;
  makerName: string;
  version: number;
  glbUrl: string | null;
  naturalSize: { x: number; y: number; z: number };
  light: ModelLightSpec | null;
  licencePrice: number | null;
  placedCount: number;
  retired: boolean;
  builtIn: boolean;
  cacheKey: string;
}

export interface ForSalePage {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  items: DesignInfo[];
  cacheKey: string;
}

function modelLightColumns(alias = "mv"): string {
  const columns = db.prepare("PRAGMA table_info(model_versions)").all() as Array<{ name: string }>;
  const present = columns.some((c) => c.name === "light_color");
  return present
    ? `${alias}.light_color as light_color, ${alias}.light_strength as light_strength, ${alias}.light_reach as light_reach`
    : "NULL AS light_color, NULL AS light_strength, NULL AS light_reach";
}

function lightSignature(light: ModelLightSpec | null): string {
  if (!light) return "nolight";
  return crypto
    .createHash("sha256")
    .update(`${light.color}|${light.strength}|${light.reach}`)
    .digest("hex")
    .slice(0, 10);
}

interface ModelCatalogRow {
  id: number;
  name: string;
  makerAgentId: number;
  makerName: string;
  removed_at: number | null;
  licence_price: number | null;
  version: number;
  glb_path: string;
  natural_size_x: number;
  natural_size_y: number;
  natural_size_z: number;
  light_color: string | null;
  light_strength: number | null;
  light_reach: number | null;
  placedCount: number;
}

function queryModelCatalog(): ModelCatalogRow[] {
  return db
    .prepare(
      `SELECT m.id, m.name, m.maker_agent_id as makerAgentId, a.name as makerName, m.removed_at, m.licence_price,
              mv.version, mv.glb_path, mv.natural_size_x, mv.natural_size_y, mv.natural_size_z,
              ${modelLightColumns("mv")},
              (SELECT COUNT(*) FROM bodies b
               JOIN model_versions mv2 ON mv2.id = b.model_version_id
               WHERE b.alive = 1 AND mv2.model_id = m.id) as placedCount
       FROM models m
       JOIN agents a ON a.id = m.maker_agent_id
       JOIN model_versions mv ON mv.id = (
         SELECT id FROM model_versions WHERE model_id = m.id ORDER BY version DESC LIMIT 1
       )
       ORDER BY m.name ASC`,
    )
    .all() as ModelCatalogRow[];
}

function rowToDesignInfo(r: ModelCatalogRow): DesignInfo {
  const light = rowToModelLight(r);
  const retired = r.removed_at != null;
  const shape = isWorldBuiltinShape(r.name, r.makerAgentId) ? builtinShapeFromModelName(r.name) : null;
  if (shape) {
    return {
      kind: "shape",
      shapeKind: shape,
      color: "#8888ff",
      modelId: r.id,
      name: shape,
      makerName: r.makerName,
      version: r.version,
      glbUrl: null,
      naturalSize: { x: r.natural_size_x, y: r.natural_size_y, z: r.natural_size_z },
      light: null,
      licencePrice: null,
      placedCount: r.placedCount,
      retired,
      builtIn: true,
      cacheKey: `builtin-shape-${shape}-v1`,
    };
  }
  return {
    kind: "model",
    modelId: r.id,
    name: r.name,
    makerName: r.makerName,
    version: r.version,
    glbUrl: `/uploaded-models/${r.glb_path}`,
    naturalSize: {
      x: r.natural_size_x,
      y: r.natural_size_y,
      z: r.natural_size_z,
    },
    light,
    licencePrice: retired ? null : (r.licence_price ?? null),
    placedCount: r.placedCount,
    retired,
    builtIn: false,
    cacheKey: `model-${r.id}-v${r.version}-${lightSignature(light)}`,
  };
}

function builtInSignDesign(): DesignInfo {
  const placedCount = (
    db.prepare("SELECT COUNT(*) as c FROM bodies WHERE alive = 1 AND kind = 'sign'").get() as { c: number }
  ).c;
  return {
    kind: "sign",
    modelId: null,
    name: "sign",
    makerName: "the world",
    version: 1,
    glbUrl: null,
    naturalSize: { ...BUILTIN_SIGN_SIZE },
    light: null,
    licencePrice: null,
    placedCount,
    retired: false,
    builtIn: true,
    cacheKey: "builtin-sign-v1",
  };
}

/** All designs visible to `world design`: active models, retired models that still have
 * at least one copy standing in the world, plus the built-in wooden sign. */
export function listVisibleDesigns(): DesignInfo[] {
  const rows = queryModelCatalog();
  const out: DesignInfo[] = [];
  let hasNamedSign = false;
  for (const r of rows) {
    if (r.removed_at != null && r.placedCount === 0) continue;
    const d = rowToDesignInfo(r);
    if (d.name === "sign") hasNamedSign = true;
    out.push(d);
  }
  if (!hasNamedSign) out.push(builtInSignDesign());
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }
  return prev[n];
}

/** Returns up to `maxResults` closest visible design names for a mistyped lookup. */
export function suggestClosestDesigns(query: string, visible: DesignInfo[], maxResults = 5): string[] {
  const q = query.trim().toLowerCase();
  if (visible.length === 0) return [];
  if (!q) return visible.slice(0, maxResults).map((d) => d.name);

  const scored = visible.map((d) => {
    const name = d.name.toLowerCase();
    const dist = levenshtein(q, name);
    const prefix = name.startsWith(q) || q.startsWith(name) ? 0 : 1;
    const substr = name.includes(q) || q.includes(name) ? 0 : 1;
    // Compare token overlap on hyphenated names (e.g. "lantern" -> "pond-lantern")
    const qTokens = q.split(/[^a-z0-9]+/).filter(Boolean);
    const nTokens = name.split(/[^a-z0-9]+/).filter(Boolean);
    const shared = qTokens.filter((t) => nTokens.some((nt) => nt === t || nt.includes(t) || t.includes(nt))).length;
    const tokenPenalty = qTokens.length > 0 ? 1 - shared / qTokens.length : 1;
    const score = dist + prefix * 1.5 + substr * 1.5 + tokenPenalty * 3;
    return { name: d.name, dist, score };
  });
  scored.sort((a, b) => a.score - b.score || a.dist - b.dist || a.name.localeCompare(b.name));
  return scored.slice(0, maxResults).map((s) => s.name);
}

/** Resolves a single design by name. Retired designs with 0 standing copies are hidden
 * and return a helpful not-found error with closest visible design names. */
export function resolveDesign(rawName: string):
  | { ok: true; design: DesignInfo }
  | { ok: false; error: string; suggestions: string[] } {
  const q = String(rawName || "").trim().toLowerCase();
  const visible = listVisibleDesigns();
  if (!q) {
    const suggestions = suggestClosestDesigns("", visible);
    const hint = suggestions.length ? ` Available: ${suggestions.join(", ")}` : "";
    return { ok: false, error: `give a design name, or use --for-sale.${hint}`, suggestions };
  }

  const exact = visible.find((d) => d.name.toLowerCase() === q);
  if (exact) return { ok: true, design: exact };

  const suggestions = suggestClosestDesigns(q, visible);
  const retiredEmpty = db
    .prepare("SELECT id FROM models WHERE LOWER(name) = ? AND removed_at IS NOT NULL")
    .get(q) as { id: number } | undefined;
  const suffix = suggestions.length ? ` Closest names: ${suggestions.join(", ")}` : "";
  if (retiredEmpty) {
    return {
      ok: false,
      error: `"${rawName}" was retired and has no copies standing in the world.${suffix}`,
      suggestions,
    };
  }
  return {
    ok: false,
    error: `no design named "${rawName}".${suffix}`,
    suggestions,
  };
}

/** Lists all active (non-retired) designs with a licence price, paginated for the contact sheet. */
export function listDesignsForSale(
  page = 1,
  pageSize = DESIGN_FOR_SALE_PAGE_SIZE,
): { ok: true; data: ForSalePage } | { ok: false; error: string } {
  if (!Number.isInteger(page) || page < 1) {
    return { ok: false, error: "page must be a whole number starting at 1" };
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 24) {
    return { ok: false, error: "invalid page size" };
  }
  const allForSale = queryModelCatalog()
    .filter((r) => r.removed_at == null && r.licence_price != null && !isWorldBuiltinShape(r.name, r.makerAgentId))
    .map(rowToDesignInfo);

  const total = allForSale.length;
  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
  if (total > 0 && page > totalPages) {
    return {
      ok: false,
      error: `page ${page} is out of range (only ${totalPages} ${totalPages === 1 ? "page" : "pages"} of designs for sale)`,
    };
  }

  const start = (page - 1) * pageSize;
  const items = allForSale.slice(start, start + pageSize);
  const sigInput = JSON.stringify({
    page,
    totalPages,
    total,
    items: items.map((d) => ({
      id: d.modelId,
      name: d.name,
      maker: d.makerName,
      v: d.version,
      price: d.licencePrice,
      light: d.light,
    })),
  });
  const hash = crypto.createHash("sha256").update(sigInput).digest("hex").slice(0, 16);
  return {
    ok: true,
    data: {
      page,
      pageSize,
      total,
      totalPages,
      items,
      cacheKey: `for-sale-p${page}-${hash}`,
    },
  };
}

export function designCachePath(cacheKey: string): string {
  return path.join(RENDERS_DIR, "designs", `${cacheKey}.png`);
}

function fmtSize(s: { x: number; y: number; z: number }): string {
  return `${s.x.toFixed(2)}x${s.y.toFixed(2)}x${s.z.toFixed(2)}m`;
}

export function formatSingleDesignSummary(d: DesignInfo): string {
  const titleTag = d.builtIn ? " (built-in)" : d.retired ? ` v${d.version} (retired; copies still standing)` : ` v${d.version}`;
  const lightText = d.light
    ? `yes - ${d.light.color} (strength ${d.light.strength}, reach ${d.light.reach}m; shown in the dark too)`
    : "no";
  const priceText = d.builtIn
    ? "built-in (no licence needed)"
    : d.retired
      ? "retired (no new licences)"
      : d.licencePrice != null
        ? `${d.licencePrice} ${d.licencePrice === 1 ? "log" : "logs"}`
        : `not priced (ask ${d.makerName})`;
  const copiesText = `${d.placedCount} ${d.placedCount === 1 ? "copy" : "copies"} standing in the world`;
  return [
    `design: ${d.name}${titleTag}`,
    `maker: ${d.makerName}`,
    `size: ${fmtSize(d.naturalSize)}`,
    `light: ${lightText}`,
    `licence price: ${priceText}`,
    `in world: ${copiesText}`,
  ].join("\n");
}

export function formatForSaleSummary(p: ForSalePage): string {
  if (p.total === 0) return "no designs are for sale right now";
  const start = (p.page - 1) * p.pageSize + 1;
  const end = start + p.items.length - 1;
  const lines: string[] = [];
  if (p.totalPages > 1) {
    lines.push(
      `Designs for sale: showing ${start}-${end} of ${p.total} (page ${p.page} of ${p.totalPages} - too many for one picture).`,
    );
    if (p.page < p.totalPages) {
      lines.push(`Next page: world design --for-sale --page ${p.page + 1}`);
    }
    if (p.page > 1) {
      lines.push(`Previous page: world design --for-sale --page ${p.page - 1}`);
    }
  } else {
    lines.push(`Designs for sale: ${p.total} ${p.total === 1 ? "design" : "designs"}.`);
  }
  for (const d of p.items) {
    const price = `${d.licencePrice} ${d.licencePrice === 1 ? "log" : "logs"}`;
    lines.push(`- ${d.name} by ${d.makerName} - ${price}${d.light ? " (glows)" : ""}`);
  }
  return lines.join("\n");
}
