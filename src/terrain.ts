// the island's shape - one pure function of (x, z),
// used identically by physics (the Rapier heightfield collider), the live/replay
// viewers and render.html (the mesh client-side, via /api/terrain), spawn/placement
// (initial y), and `look`'s named-place line. Everything here is deterministic code,
// no textures or external assets - "everything original, made in code or Blender," and
// no randomness beyond fixed, seeded-by-position noise, so the same (x, z) always
// yields the same height.
import { ISLAND_RADIUS } from "./config.js";

// "Replay keeps the landscape version with each step, so later changes don't alter the
// past" - recorded into action_log.world_rules (see replay.ts) exactly like every other
// world-shaping constant already is. Bump this, and branch terrainHeightAt/terrainProps
// on it, the day the shape actually changes; a step recorded under an older version
// re-derives that version's shape, not today's.
// Version 0 = the original bare 10m green disc before this landscape existed.
// Version 1 = the ~120m floating island with flat meadow, hill, pond, beach, trees, cliff,
// and rocky underside.
export const LANDSCAPE_VERSION = 1;

// "A wide, truly flat meadow in the middle, at least half of the whole surface" -
// (44/60)^2 ≈ 0.538 of the island's top-down area, comfortably over half, kept exactly
// flat (height 0) with zero noise inside this radius.
export const MEADOW_RADIUS = 44;
const RIM_WIDTH = ISLAND_RADIUS - MEADOW_RADIUS; // 16
export const POND_WATER_Y = -0.34;

function clamp01(t: number): number {
  return Math.max(0, Math.min(1, t));
}
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}
// Eases 0->1->0 as x goes from edge0 through the midpoint back to edge1 - the radial
// "bump" shape the pond and the cliff-sector roughness both use.
function bump(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return Math.sin(Math.PI * t);
}

function normalizeAngle(theta: number): number {
  let t = theta % (Math.PI * 2);
  if (t < 0) t += Math.PI * 2;
  return t;
}
// Smallest signed difference between two angles, wrapped to [-pi, pi] - how far theta
// is from a zone's center, in either direction.
function angleDelta(theta: number, center: number): number {
  let d = normalizeAngle(theta) - normalizeAngle(center);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}
const DEG = Math.PI / 180;

// ---- The six named zones. Each has an angular center/half-width (how wide its slice
// of the rim is) plus BLEND_DEG of smooth fade into its neighbors on both sides, so the
// height field has no hard seams anywhere - and a radial profile, a function of
// distance from the island center, that only matters between MEADOW_RADIUS and
// ISLAND_RADIUS (the meadow itself is always flat; see terrainHeightAt). ----
const BLEND_DEG = 20 * DEG;

interface Zone {
  name: string;
  center: number; // radians
  halfWidth: number; // radians, before blending
  profile: (r: number, x: number, z: number) => number;
}

const HILL_PEAK = 6; // meters - gentle enough that a 16m run up from the meadow edge
// stays walkable on foot while steep enough for a ball to roll cleanly down onto the meadow.
const POND_DEPTH = 1.2; // meters - "shallow... walkable"
const BEACH_DROP = 0.3; // meters - barely a slope, a true beach taper
const CLIFF_PLATEAU = 1.2; // meters - the cliff sector sits a bit proud of the meadow

// Cheap, deterministic, position-seeded "noise" - no RNG state, same input always gives
// the same output. Used for the trees/rocks sector's rolling ground and the cliff
// sector's rougher texture; amplitude is the caller's concern, not baked in here.
function wobble(x: number, z: number): number {
  return (
    0.6 * Math.sin(x * 0.5 + 1.7) * Math.cos(z * 0.37 - 0.4) +
    0.4 * Math.sin(x * 1.3 - 0.9) * Math.sin(z * 0.9 + 2.1) +
    0.25 * Math.sin((x + z) * 0.21 + 0.5)
  );
}

const ZONES: Zone[] = [
  {
    name: "the hill",
    center: 35 * DEG,
    halfWidth: 35 * DEG,
    // Rises smoothly from the meadow's edge to a peak right at the island's edge - "a
    // gentle hill to look out from": the summit doubles as the lookout point over the rim.
    profile: (r) => HILL_PEAK * smoothstep(MEADOW_RADIUS, ISLAND_RADIUS, r),
  },
  {
    name: "the pond",
    center: 125 * DEG,
    halfWidth: 25 * DEG,
    // A basin: dips down around the middle of the rim band, rises back to meadow level
    // at both the inner edge and the outer edge - "shallow and walkable."
    profile: (r) => -POND_DEPTH * bump(MEADOW_RADIUS, ISLAND_RADIUS, r),
  },
  {
    name: "the beach",
    center: 170 * DEG,
    halfWidth: 20 * DEG,
    // A gentle, near-flat taper down toward the edge.
    profile: (r) => -BEACH_DROP * smoothstep(MEADOW_RADIUS, ISLAND_RADIUS, r),
  },
  {
    name: "the trees",
    center: 235 * DEG,
    halfWidth: 45 * DEG,
    // Rolling, slightly bumpy ground for the grove and its rocks - never steep.
    profile: (r, x, z) => 0.3 * smoothstep(MEADOW_RADIUS, MEADOW_RADIUS + 4, r) + wobble(x, z) * 0.5,
  },
  {
    name: "the cliff",
    center: 320 * DEG,
    halfWidth: 40 * DEG,
    // A small tableland, rougher-textured than anywhere else - the actual "cliff" drop
    // is the jagged island edge itself (see islandRadiusAt), not this profile.
    profile: (r, x, z) =>
      CLIFF_PLATEAU * smoothstep(MEADOW_RADIUS, MEADOW_RADIUS + 5, r) + wobble(x, z) * 0.7,
  },
];

export const NAMED_PLACE_NAMES = ["the meadow", ...ZONES.map((z) => z.name)] as const;

function zoneWeight(zone: Zone, theta: number): number {
  const d = Math.abs(angleDelta(theta, zone.center));
  return 1 - smoothstep(zone.halfWidth, zone.halfWidth + BLEND_DEG, d);
}

/** The nominal rim-band height at (x, z), before the island-edge cutoff - a weighted
 * blend of whichever zone(s) are nearby, so neighboring zones fade into each other
 * rather than meeting at a seam. */
function rimHeight(x: number, z: number, r: number, theta: number): number {
  let weighted = 0;
  let totalWeight = 0;
  for (const zone of ZONES) {
    const w = zoneWeight(zone, theta);
    if (w <= 0) continue;
    weighted += w * zone.profile(r, x, z);
    totalWeight += w;
  }
  return totalWeight > 1e-6 ? weighted / totalWeight : 0;
}

/** Which zone most defines this angle - what `look` reports as the nearest named place
 * once you're off the meadow. */
function dominantZoneName(theta: number): string {
  let best = ZONES[0];
  let bestWeight = -1;
  for (const zone of ZONES) {
    const w = zoneWeight(zone, theta);
    if (w > bestWeight) {
      bestWeight = w;
      best = zone;
    }
  }
  return best.name;
}

/** The island's edge radius at a given angle - mostly a gentle, almost-circular ripple,
 * amplified into a genuinely jagged line specifically through the cliff sector ("a
 * rougher cliff on one side"). Crossing this radius is "off the island." */
export function islandRadiusAt(theta: number, version = LANDSCAPE_VERSION): number {
  if (version === 0) return 10;
  const cliffZone = ZONES.find((z) => z.name === "the cliff")!;
  const cliffAmount = zoneWeight(cliffZone, theta);
  return (
    ISLAND_RADIUS +
    0.5 * Math.sin(theta * 7) +
    cliffAmount * 3 * Math.sin(theta * 23 + 1.3)
  );
}

const EDGE_DROP_PER_METER = 14; // past the edge radius, height falls away this fast -
// steep enough that FALL_RESPAWN_Y (-5) is crossed within under half a meter past the
// edge, i.e. "still has an edge to fall off," not a long ramp down.

/** The ground height at (x, z) - the single source of truth physics, every renderer,
 * spawn/placement, and the named-place lookup all share. */
export function terrainHeightAt(x: number, z: number, version = LANDSCAPE_VERSION): number {
  const r = Math.hypot(x, z);
  const theta = Math.atan2(z, x);
  const edgeR = islandRadiusAt(theta, version);
  if (version === 0) {
    if (r > edgeR) return -(r - edgeR) * EDGE_DROP_PER_METER;
    return 0;
  }
  if (r > edgeR) {
    return rimHeight(x, z, edgeR, theta) - (r - edgeR) * EDGE_DROP_PER_METER;
  }
  if (r <= MEADOW_RADIUS) return 0;
  return rimHeight(x, z, r, theta);
}

/** Is (x, z) still standing on the island, not already past the (angle-dependent) edge? */
export function isOnIsland(x: number, z: number, version = LANDSCAPE_VERSION): boolean {
  const r = Math.hypot(x, z);
  return r <= islandRadiusAt(Math.atan2(z, x), version);
}

/** Metres from (x, z) to the island's edge: positive while still standing on the island,
 * zero right at the edge radius and negative once past it. `look` uses this to warn an
 * agent before a step takes them over. */
export function distanceToIslandEdge(x: number, z: number, version = LANDSCAPE_VERSION): number {
  return islandRadiusAt(Math.atan2(z, x), version) - Math.hypot(x, z);
}

/** "A few named places... `look` mentions the nearest one." The meadow is everything
 * inside MEADOW_RADIUS; past it, whichever zone's angular slice you're in. */
export function nearestNamedPlace(x: number, z: number): string {
  const r = Math.hypot(x, z);
  if (r <= MEADOW_RADIUS) return "the meadow";
  return dominantZoneName(Math.atan2(z, x));
}

// ---- The physics grid: one shared array, computed once. ----
export const GRID_CELLS = 64;
export const GRID_SPAN = 2 * (ISLAND_RADIUS + 4); // a little past the island's own radius
// on every side, so the grid's edge is comfortably in "already fell" territory, never a
// sharp cutoff right at the mesh boundary itself.
const CELL_SIZE = GRID_SPAN / GRID_CELLS;

export interface HeightGrid {
  nrows: number; // z divisions
  ncols: number; // x divisions
  heights: Float32Array; // column-major: heights[col * (nrows + 1) + row]
  scaleX: number;
  scaleZ: number;
}

/** World x for grid column i, world z for grid row j (0..GRID_CELLS each) - exported so
 * physics.ts and anything else building/reading the grid agrees on the same mapping. */
export function gridColToX(i: number): number {
  return -GRID_SPAN / 2 + i * CELL_SIZE;
}
export function gridRowToZ(j: number): number {
  return -GRID_SPAN / 2 + j * CELL_SIZE;
}

let cachedGrid: HeightGrid | null = null;

/** Builds (once; cached after) the full height grid - the data Rapier's heightfield
 * collider is built from. */
export function buildHeightGrid(): HeightGrid {
  if (cachedGrid) return cachedGrid;
  const nrows = GRID_CELLS;
  const ncols = GRID_CELLS;
  const heights = new Float32Array((nrows + 1) * (ncols + 1));
  for (let i = 0; i <= ncols; i++) {
    const x = gridColToX(i);
    for (let j = 0; j <= nrows; j++) {
      const z = gridRowToZ(j);
      heights[i * (nrows + 1) + j] = terrainHeightAt(x, z);
    }
  }
  cachedGrid = { nrows, ncols, heights, scaleX: GRID_SPAN, scaleZ: GRID_SPAN };
  return cachedGrid;
}

export interface TerrainProp {
  kind: "tree" | "rock";
  variant: number; // 0 = pine / angular boulder, 1 = broadleaf / flat slab
  x: number;
  z: number;
  y: number; // ground height at (x, z) - so the client can place it without re-querying
  scale: number;
  rotationY: number;
  colliderRadius: number; // static physics obstacle radius (0.45*scale trunk / 0.75*scale rock)
}

export interface UndersideRock {
  x: number;
  y: number;
  z: number;
  scaleX: number;
  scaleY: number;
  scaleZ: number;
  rotationY: number;
}

let cachedProps: TerrainProp[] | null = null;

/** A fixed, deterministic scattering of trees/rocks in their own sector plus a few
 * rocks along the cliff - "scenery belongs to the world," so these are never written
 * to the bodies table at all: there's no bodyId for push/remove to find, which is what
 * actually makes them unpushable/unremovable, not a special-cased check. Minimum spacing
 * keeps clear walking paths through the grove so every spot stays reachable on foot. */
export function terrainProps(version = LANDSCAPE_VERSION): TerrainProp[] {
  if (version === 0) return [];
  if (cachedProps) return cachedProps;
  const props: TerrainProp[] = [];
  // A small deterministic PRNG (mulberry32) seeded fixed, not Math.random() - the
  // scattering must be identical every time the server starts, same as the shape itself.
  let seed = 0x5eed1e55;
  const next = () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const tooClose = (x: number, z: number, minDist: number) =>
    props.some((p) => Math.hypot(p.x - x, p.z - z) < minDist);

  const treesCenter = 235 * DEG;
  for (let k = 0; k < 40 && props.length < 22; k++) {
    const theta = treesCenter + (next() - 0.5) * 82 * DEG;
    const r = MEADOW_RADIUS + 1.8 + next() * (RIM_WIDTH - 3.6);
    const x = Math.cos(theta) * r;
    const z = Math.sin(theta) * r;
    if (!isOnIsland(x, z) || tooClose(x, z, 4.2)) continue;
    const kind: "tree" | "rock" = next() < 0.74 ? "tree" : "rock";
    const scale = 0.85 + next() * 0.85;
    const variant = next() < 0.62 ? 0 : 1;
    props.push({
      kind,
      variant,
      x,
      z,
      y: terrainHeightAt(x, z),
      scale,
      rotationY: next() * Math.PI * 2,
      colliderRadius: kind === "tree" ? 0.35 * scale : 0.72 * scale,
    });
  }
  const cliffCenter = 320 * DEG;
  let cliffRocks = 0;
  for (let k = 0; k < 24 && cliffRocks < 9; k++) {
    const theta = cliffCenter + (next() - 0.5) * 72 * DEG;
    const r = MEADOW_RADIUS + 2.0 + next() * (RIM_WIDTH - 4.0);
    const x = Math.cos(theta) * r;
    const z = Math.sin(theta) * r;
    if (!isOnIsland(x, z) || tooClose(x, z, 4.0)) continue;
    const scale = 0.7 + next() * 1.15;
    const variant = next() < 0.5 ? 0 : 1;
    props.push({
      kind: "rock",
      variant,
      x,
      z,
      y: terrainHeightAt(x, z),
      scale,
      rotationY: next() * Math.PI * 2,
      colliderRadius: 0.72 * scale,
    });
    cliffRocks++;
  }
  // Two small shoreline pebbles/boulders near the edge of the pond/beach for visual framing.
  for (const [deg, r, scale] of [
    [104, 49.5, 0.75],
    [146, 51.0, 0.68],
  ] as const) {
    const theta = deg * DEG;
    const x = Math.cos(theta) * r;
    const z = Math.sin(theta) * r;
    if (isOnIsland(x, z) && !tooClose(x, z, 3.0)) {
      props.push({
        kind: "rock",
        variant: 1,
        x,
        z,
        y: terrainHeightAt(x, z),
        scale,
        rotationY: deg * 0.1,
        colliderRadius: 0.65 * scale,
      });
    }
  }
  cachedProps = props;
  return cachedProps;
}

/** Done-when: "the share of the island that is flat." A cell counts as flat if its
 * steepest neighbor-to-neighbor slope is under FLAT_SLOPE_DEG - "flat" meaning "an
 * agent or object just rests here," not literally zero grade. */
const FLAT_SLOPE_DEG = 5;
export function flatAreaFraction(): { flatFraction: number; flatSlopeDegrees: number } {
  const grid = buildHeightGrid();
  const { nrows, ncols, heights } = grid;
  let onIslandCount = 0;
  let flatCount = 0;
  const maxSlopeDeg = (dx: number, dz: number, dh: number) => Math.atan2(Math.abs(dh), Math.hypot(dx, dz)) / DEG;
  for (let i = 0; i <= ncols; i++) {
    const x = gridColToX(i);
    for (let j = 0; j <= nrows; j++) {
      const z = gridRowToZ(j);
      if (!isOnIsland(x, z)) continue;
      onIslandCount++;
      const h0 = heights[i * (nrows + 1) + j];
      let worst = 0;
      if (i < ncols) worst = Math.max(worst, maxSlopeDeg(CELL_SIZE, 0, heights[(i + 1) * (nrows + 1) + j] - h0));
      if (j < nrows) worst = Math.max(worst, maxSlopeDeg(0, CELL_SIZE, heights[i * (nrows + 1) + j + 1] - h0));
      if (worst <= FLAT_SLOPE_DEG) flatCount++;
    }
  }
  return { flatFraction: onIslandCount > 0 ? flatCount / onIslandCount : 0, flatSlopeDegrees: FLAT_SLOPE_DEG };
}

// ---- Low-poly render mesh builder (shared via /api/terrain for live viewer, replay,
// and render.html, versioned by LANDSCAPE_VERSION so past steps keep their own ground). ----

export interface IndexedMeshData {
  positions: number[]; // flat [x,y,z,...]
  colors: number[]; // flat [r,g,b,...] in 0..1
  indices: number[]; // triangle vertex indices
}

export interface NamedPlacePoint {
  name: string;
  x: number;
  y: number;
  z: number;
}

export interface TerrainPayload {
  version: number;
  islandRadius: number;
  meadowRadius: number;
  pondWaterY: number;
  places: NamedPlacePoint[];
  topMesh: IndexedMeshData;
  undersideMesh: IndexedMeshData;
  pondWaterMesh: IndexedMeshData | null;
  props: TerrainProp[];
  undersideRocks: UndersideRock[];
  flatArea: { flatFraction: number; flatSlopeDegrees: number };
}

function r3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

type RGB = [number, number, number];
function lerpRgb(a: RGB, b: RGB, t: number): RGB {
  const k = clamp01(t);
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

// Low-poly palette: clear, cheerful, readable in small 960x540 pictures and harmonious with the busts.
const COL_MEADOW: RGB = [0.43, 0.67, 0.29];
const COL_MEADOW_ALT: RGB = [0.47, 0.70, 0.31];
const COL_HILL_LOW: RGB = [0.46, 0.69, 0.30];
const COL_HILL_TOP: RGB = [0.58, 0.74, 0.34];
const COL_POND_BANK: RGB = [0.48, 0.56, 0.38];
const COL_POND_BED: RGB = [0.29, 0.42, 0.38];
const COL_BEACH: RGB = [0.87, 0.79, 0.58];
const COL_TREES_FLOOR: RGB = [0.33, 0.54, 0.25];
const COL_CLIFF_TOP: RGB = [0.48, 0.50, 0.53];
const COL_SOIL_LIP: RGB = [0.45, 0.36, 0.26];
const COL_ROCK_MID: RGB = [0.37, 0.39, 0.43];
const COL_ROCK_DEEP: RGB = [0.23, 0.25, 0.30];

function surfaceColorAt(x: number, z: number, r: number, theta: number, y: number): RGB {
  // Subtle deterministic variation so low-poly facets have life without looking noisy.
  const v = 0.5 + 0.5 * Math.sin(x * 0.23 + z * 0.19);
  const meadowBase = lerpRgb(COL_MEADOW, COL_MEADOW_ALT, v * 0.5);
  if (r <= MEADOW_RADIUS - 1) return meadowBase;

  const rimBlend = smoothstep(MEADOW_RADIUS - 1, MEADOW_RADIUS + 4, r);
  let cr = 0,
    cg = 0,
    cb = 0,
    totalW = 0;

  for (const zone of ZONES) {
    const w = zoneWeight(zone, theta);
    if (w <= 0) continue;
    let col: RGB = meadowBase;
    if (zone.name === "the hill") {
      col = lerpRgb(COL_HILL_LOW, COL_HILL_TOP, clamp01(y / HILL_PEAK));
    } else if (zone.name === "the pond") {
      const depthT = clamp01(-y / POND_DEPTH);
      col = lerpRgb(COL_POND_BANK, COL_POND_BED, smoothstep(0.05, 0.65, depthT));
    } else if (zone.name === "the beach") {
      const sandT = smoothstep(MEADOW_RADIUS, MEADOW_RADIUS + 5.5, r);
      col = lerpRgb(meadowBase, COL_BEACH, sandT);
    } else if (zone.name === "the trees") {
      col = lerpRgb(COL_TREES_FLOOR, COL_MEADOW, v * 0.25);
    } else if (zone.name === "the cliff") {
      const rockT = smoothstep(MEADOW_RADIUS, MEADOW_RADIUS + 5, r);
      col = lerpRgb(COL_SOIL_LIP, COL_CLIFF_TOP, rockT);
    }
    cr += w * col[0];
    cg += w * col[1];
    cb += w * col[2];
    totalW += w;
  }
  const zoneCol: RGB = totalW > 1e-6 ? [cr / totalW, cg / totalW, cb / totalW] : meadowBase;
  return lerpRgb(meadowBase, zoneCol, rimBlend);
}

function buildLegacyV0Payload(): TerrainPayload {
  const segs = 32;
  const rTop = 10;
  const rBot = 9;
  const topPos: number[] = [0, 0, 0];
  const topCol: number[] = [0.35, 0.56, 0.24];
  const topIdx: number[] = [];
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    topPos.push(r3(Math.cos(a) * rTop), 0, r3(Math.sin(a) * rTop));
    topCol.push(0.35, 0.56, 0.24);
    const next = i + 1 < segs ? i + 2 : 1;
    topIdx.push(0, next, i + 1);
  }
  const uPos: number[] = [0, -1, 0];
  const uCol: number[] = [0.35, 0.56, 0.24];
  const uIdx: number[] = [];
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    uPos.push(r3(Math.cos(a) * rTop), 0, r3(Math.sin(a) * rTop));
    uCol.push(0.35, 0.56, 0.24);
    uPos.push(r3(Math.cos(a) * rBot), -1, r3(Math.sin(a) * rBot));
    uCol.push(0.3, 0.48, 0.2);
  }
  for (let i = 0; i < segs; i++) {
    const n = (i + 1) % segs;
    const t0 = 1 + i * 2,
      b0 = t0 + 1;
    const t1 = 1 + n * 2,
      b1 = t1 + 1;
    uIdx.push(t0, t1, b1, t0, b1, b0);
    uIdx.push(0, b0, b1);
  }
  return {
    version: 0,
    islandRadius: 10,
    meadowRadius: 10,
    pondWaterY: -10,
    places: [{ name: "the meadow", x: 0, y: 0, z: 0 }],
    topMesh: { positions: topPos, colors: topCol, indices: topIdx },
    undersideMesh: { positions: uPos, colors: uCol, indices: uIdx },
    pondWaterMesh: null,
    props: [],
    undersideRocks: [],
    flatArea: { flatFraction: 1, flatSlopeDegrees: FLAT_SLOPE_DEG },
  };
}

const payloadCache = new Map<number, TerrainPayload>();

/** Builds (and caches) the full low-poly render payload for a given landscape version.
 * Used by /api/terrain so live viewer, replay viewer, and render.html all draw the exact
 * same island matching Rapier's heightfield. */
export function buildTerrainPayload(version = LANDSCAPE_VERSION): TerrainPayload {
  const v = Number.isFinite(version) ? Math.floor(version) : LANDSCAPE_VERSION;
  const cached = payloadCache.get(v);
  if (cached) return cached;
  if (v === 0) {
    const legacy = buildLegacyV0Payload();
    payloadCache.set(0, legacy);
    return legacy;
  }

  // ---- 1. Top surface mesh: polar rings from center out to exact islandRadiusAt(theta) ----
  const angularSegs = 72;
  // Fractions of edgeR: 6 rings across the flat meadow (0..MEADOW_RADIUS), then 10 dense
  // rings across the 16m character rim so hill, pond basin, beach, and cliff read crisply.
  const meadowFracs = [0.18, 0.36, 0.54, 0.72, 0.88, 1.0];
  const rimFracs = [0.1, 0.22, 0.34, 0.46, 0.58, 0.7, 0.82, 0.92, 1.0];
  const totalRings = meadowFracs.length + rimFracs.length;

  const topPos: number[] = [0, 0, 0];
  const topCol: number[] = [r3(COL_MEADOW[0]), r3(COL_MEADOW[1]), r3(COL_MEADOW[2])];
  const topIdx: number[] = [];

  // Keep the exact outer perimeter ring so the rocky underside stitches seamlessly to it.
  const perimeter: Array<{ x: number; y: number; z: number; theta: number; edgeR: number }> = [];

  for (let ri = 0; ri < totalRings; ri++) {
    for (let ai = 0; ai < angularSegs; ai++) {
      const theta = (ai / angularSegs) * Math.PI * 2;
      const edgeR = islandRadiusAt(theta, v);
      let r: number;
      if (ri < meadowFracs.length) {
        r = MEADOW_RADIUS * meadowFracs[ri];
      } else {
        const rf = rimFracs[ri - meadowFracs.length];
        r = MEADOW_RADIUS + (edgeR - MEADOW_RADIUS) * rf;
      }
      const x = Math.cos(theta) * r;
      const z = Math.sin(theta) * r;
      const y = r <= MEADOW_RADIUS ? 0 : rimHeight(x, z, r, theta);
      const col = surfaceColorAt(x, z, r, theta, y);
      topPos.push(r3(x), r3(y), r3(z));
      topCol.push(r3(col[0]), r3(col[1]), r3(col[2]));
      if (ri === totalRings - 1) {
        perimeter.push({ x, y, z, theta, edgeR });
      }
    }
  }

  // Center fan (CCW when viewed from +Y so normals point upward)
  for (let ai = 0; ai < angularSegs; ai++) {
    const a0 = 1 + ai;
    const a1 = 1 + ((ai + 1) % angularSegs);
    topIdx.push(0, a1, a0);
  }
  // Ring quads
  for (let ri = 0; ri < totalRings - 1; ri++) {
    const base0 = 1 + ri * angularSegs;
    const base1 = 1 + (ri + 1) * angularSegs;
    for (let ai = 0; ai < angularSegs; ai++) {
      const an = (ai + 1) % angularSegs;
      const i00 = base0 + ai;
      const i01 = base0 + an;
      const i10 = base1 + ai;
      const i11 = base1 + an;
      topIdx.push(i00, i01, i11, i00, i11, i10);
    }
  }

  // ---- 2. Rocky underside mesh: stitched to perimeter, tapering in jagged low-poly strata ----
  const uPos: number[] = [];
  const uCol: number[] = [];
  const uIdx: number[] = [];

  // Ring 0 = exact top perimeter (seamless edge); subsequent rings step down and inward
  // with deterministic craggy variation so the island reads as a torn chunk of floating rock.
  const strata: Array<{ rScale: number; depth: number; cragR: number; cragY: number; col: RGB }> = [
    { rScale: 1.0, depth: 0.0, cragR: 0.0, cragY: 0.0, col: COL_SOIL_LIP },
    { rScale: 0.985, depth: 2.6, cragR: 1.4, cragY: 0.7, col: COL_SOIL_LIP },
    { rScale: 0.91, depth: 6.5, cragR: 3.0, cragY: 1.4, col: COL_ROCK_MID },
    { rScale: 0.76, depth: 12.2, cragR: 4.0, cragY: 2.1, col: COL_ROCK_MID },
    { rScale: 0.54, depth: 18.5, cragR: 3.8, cragY: 2.4, col: COL_ROCK_DEEP },
    { rScale: 0.28, depth: 23.8, cragR: 2.6, cragY: 2.2, col: COL_ROCK_DEEP },
  ];

  const cliffZone = ZONES.find((z) => z.name === "the cliff")!;
  for (let si = 0; si < strata.length; si++) {
    const s = strata[si];
    for (let ai = 0; ai < angularSegs; ai++) {
      const p = perimeter[ai];
      if (si === 0) {
        uPos.push(r3(p.x), r3(p.y), r3(p.z));
        uCol.push(r3(s.col[0]), r3(s.col[1]), r3(s.col[2]));
        continue;
      }
      const cliffBoost = 1 + 0.55 * zoneWeight(cliffZone, p.theta);
      const n1 = Math.sin(p.theta * 5 + si * 1.9) * Math.cos(p.theta * 11 - si * 0.8);
      const n2 = Math.sin(p.theta * 13 + si * 2.7) * 0.5 + Math.cos(p.theta * 3 + si) * 0.5;
      const rr = Math.max(2, p.edgeR * s.rScale + n1 * s.cragR * cliffBoost);
      const yy = p.y * (1 - si / strata.length) - s.depth - Math.abs(n2) * s.cragY * cliffBoost;
      const shade = 0.88 + 0.22 * (0.5 + 0.5 * n1);
      uPos.push(r3(Math.cos(p.theta) * rr), r3(yy), r3(Math.sin(p.theta) * rr));
      uCol.push(r3(clamp01(s.col[0] * shade)), r3(clamp01(s.col[1] * shade)), r3(clamp01(s.col[2] * shade)));
    }
  }
  // Bottom keel apex (slightly off-center for organic rocky asymmetry)
  const apexIndex = strata.length * angularSegs;
  uPos.push(2.4, -28.5, -1.8);
  uCol.push(r3(COL_ROCK_DEEP[0] * 0.85), r3(COL_ROCK_DEEP[1] * 0.85), r3(COL_ROCK_DEEP[2] * 0.85));

  // Connect underside strata rings (outward-facing winding: looking from below/outside,
  // ring si -> si+1 goes downward while ai -> an goes clockwise from +Y / counter-clockwise from outside).
  for (let si = 0; si < strata.length - 1; si++) {
    const base0 = si * angularSegs;
    const base1 = (si + 1) * angularSegs;
    for (let ai = 0; ai < angularSegs; ai++) {
      const an = (ai + 1) % angularSegs;
      const i00 = base0 + ai;
      const i01 = base0 + an;
      const i10 = base1 + ai;
      const i11 = base1 + an;
      uIdx.push(i00, i01, i11, i00, i11, i10);
    }
  }
  // Cap bottom keel to apex (outward/downward-facing winding)
  const lastBase = (strata.length - 1) * angularSegs;
  for (let ai = 0; ai < angularSegs; ai++) {
    const an = (ai + 1) % angularSegs;
    uIdx.push(lastBase + ai, lastBase + an, apexIndex);
  }

  // ---- 3. Pond water surface mesh (only covers the depressed pond basin, never the beach) ----
  const wPos: number[] = [];
  const wCol: number[] = [];
  const wIdx: number[] = [];
  const pondAngSegs = 32;
  const pondRadSegs = 14;
  const pondMinDeg = 90;
  const pondMaxDeg = 158;
  const pondMinR = MEADOW_RADIUS + 0.3;
  const pondMaxR = ISLAND_RADIUS - 0.3;
  const wGrid: number[][] = [];
  const wUnder: boolean[][] = [];
  for (let ai = 0; ai <= pondAngSegs; ai++) {
    const theta = (pondMinDeg + (ai / pondAngSegs) * (pondMaxDeg - pondMinDeg)) * DEG;
    const row: number[] = [];
    const uRow: boolean[] = [];
    for (let ri = 0; ri <= pondRadSegs; ri++) {
      const r = pondMinR + (ri / pondRadSegs) * (pondMaxR - pondMinR);
      const x = Math.cos(theta) * r;
      const z = Math.sin(theta) * r;
      const h = terrainHeightAt(x, z, v);
      const idx = wPos.length / 3;
      wPos.push(r3(x), POND_WATER_Y, r3(z));
      const depth = clamp01((POND_WATER_Y - h) / Math.max(0.1, POND_DEPTH + POND_WATER_Y));
      const col = lerpRgb([0.30, 0.74, 0.80], [0.10, 0.44, 0.64], depth);
      wCol.push(r3(col[0]), r3(col[1]), r3(col[2]));
      row.push(idx);
      uRow.push(h < POND_WATER_Y - 0.01 && isOnIsland(x, z, v));
    }
    wGrid.push(row);
    wUnder.push(uRow);
  }
  // Emit a quad only where at least one corner sits below water level, so the shoreline
  // tucks smoothly under the sloping pond bank with zero exposed hard edges.
  for (let ai = 0; ai < pondAngSegs; ai++) {
    for (let ri = 0; ri < pondRadSegs; ri++) {
      if (wUnder[ai][ri] || wUnder[ai + 1][ri] || wUnder[ai][ri + 1] || wUnder[ai + 1][ri + 1]) {
        const i00 = wGrid[ai][ri];
        const i10 = wGrid[ai + 1][ri];
        const i01 = wGrid[ai][ri + 1];
        const i11 = wGrid[ai + 1][ri + 1];
        wIdx.push(i00, i10, i11, i00, i11, i01);
      }
    }
  }

  // ---- 4. Floating satellite rock chunks around the underside keel ----
  const undersideRocks: UndersideRock[] = [
    { x: 26, y: -22, z: 18, scaleX: 3.4, scaleY: 4.8, scaleZ: 3.1, rotationY: 0.4 },
    { x: -24, y: -24, z: 22, scaleX: 2.8, scaleY: 3.8, scaleZ: 2.6, rotationY: 1.7 },
    { x: -30, y: -19, z: -18, scaleX: 3.8, scaleY: 5.2, scaleZ: 3.2, rotationY: 2.9 },
    { x: 20, y: -26, z: -26, scaleX: 3.1, scaleY: 4.5, scaleZ: 2.9, rotationY: 0.9 },
    { x: 6, y: -32, z: 9, scaleX: 2.2, scaleY: 3.2, scaleZ: 2.0, rotationY: 2.1 },
    { x: -11, y: -30, z: -8, scaleX: 2.5, scaleY: 3.4, scaleZ: 2.2, rotationY: 4.3 },
    { x: 42, y: -13, z: -28, scaleX: 2.6, scaleY: 4.0, scaleZ: 2.4, rotationY: 5.1 },
  ];

  // ---- 5. Named landmark coordinates ----
  const places: NamedPlacePoint[] = [
    { name: "the meadow", x: 0, y: 0, z: 0 },
    ...ZONES.map((z) => {
      const r = z.name === "the hill" ? 57 : 52;
      const x = r3(Math.cos(z.center) * r);
      const zz = r3(Math.sin(z.center) * r);
      return { name: z.name, x, y: r3(terrainHeightAt(x, zz, v)), z: zz };
    }),
  ];

  const payload: TerrainPayload = {
    version: v,
    islandRadius: ISLAND_RADIUS,
    meadowRadius: MEADOW_RADIUS,
    pondWaterY: POND_WATER_Y,
    places,
    topMesh: { positions: topPos, colors: topCol, indices: topIdx },
    undersideMesh: { positions: uPos, colors: uCol, indices: uIdx },
    pondWaterMesh: wIdx.length > 0 ? { positions: wPos, colors: wCol, indices: wIdx } : null,
    props: terrainProps(v),
    undersideRocks,
    flatArea: flatAreaFraction(),
  };
  payloadCache.set(v, payload);
  return payload;
}
