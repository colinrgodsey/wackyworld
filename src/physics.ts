import RAPIER from "@dimforge/rapier3d-compat";
import { PHYSICS_DT, PHYSICS_MAX_STEPS, PHYSICS_SETTLE_VELOCITY, FALL_RESPAWN_Y } from "./config.js";
import { buildHeightGrid, terrainProps } from "./terrain.js";

let ready = false;
export async function initPhysics(): Promise<void> {
  if (ready) return;
  await RAPIER.init();
  ready = true;
}

export interface PhysInput {
  id: number;
  kind?: string; // "agent" | "box" | "sphere" | "model"
  shape?: string | null;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
}

export interface PhysOutput {
  id: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  fell: boolean;
}

export interface PathPoint {
  tMs: number; // milliseconds since this settle() call started
  x: number;
  y: number;
  z: number;
}

// "store its path... about 15 times a second
// until it settles." PHYSICS_DT is 1/60s, so sample every 4th step (~15Hz).
const PATH_SAMPLE_EVERY_N_STEPS = Math.max(1, Math.round(1 / 15 / PHYSICS_DT));
// "skip points that lie on a straight line between their neighbors" - how far off that
// line (meters) still counts as "on" it. Generous enough to collapse near-identical
// floating-point samples from a body at rest without ever visibly cutting a corner.
const COLLINEAR_EPSILON = 0.01;
// "Skip objects that didn't move." A body already at rest is still re-simulated from
// scratch every action (gravity applied, contact resolved within a step or two) and
// ends up a hair off its exact starting point even though nothing really moved - this
// is deliberately much bigger than COLLINEAR_EPSILON (which only governs how many
// points survive along an ACTUAL path) so that settling noise alone never counts as
// motion. Exported: world-state.ts's settleAndPersist uses the same threshold to decide
// whether a body's row is even worth writing back, for the same reason.
export const MOVED_EPSILON = 0.05;

function pointLineDistance(p: PathPoint, a: PathPoint, b: PathPoint): number {
  const abx = b.x - a.x,
    aby = b.y - a.y,
    abz = b.z - a.z;
  const abLenSq = abx * abx + aby * aby + abz * abz;
  if (abLenSq < 1e-12) return Math.hypot(p.x - a.x, p.y - a.y, p.z - a.z);
  const apx = p.x - a.x,
    apy = p.y - a.y,
    apz = p.z - a.z;
  const t = (apx * abx + apy * aby + apz * abz) / abLenSq;
  const cx = a.x + abx * t,
    cy = a.y + aby * t,
    cz = a.z + abz * t;
  return Math.hypot(p.x - cx, p.y - cy, p.z - cz);
}

/** Drops points that sit within COLLINEAR_EPSILON of the straight line between their
 * neighbors - skip points that lie on a straight line between their neighbors, applied
 * iteratively since dropping one point can make its OTHER neighbor
 * newly collinear with what's now next to it. */
function simplifyPath(points: PathPoint[]): PathPoint[] {
  if (points.length <= 2) return points;
  const kept = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = kept[kept.length - 1];
    const next = points[i + 1];
    if (pointLineDistance(points[i], prev, next) > COLLINEAR_EPSILON) {
      kept.push(points[i]);
    }
  }
  kept.push(points[points.length - 1]);
  return kept;
}

export interface SettleResult {
  outputs: Map<number, PhysOutput>;
  // Simplified, sampled path per body - omitted entirely for a body whose start and end
  // position are identical (objects that did not move are skipped).
  paths: Map<number, PathPoint[]>;
}

/**
 * Rebuilds a fresh physics world from the given bodies' last-known state (SQLite is
 * always the source of truth between actions - see db.ts), steps gravity/collision
 * until everything settles or a step limit is hit, and returns the result plus each
 * moved body's sampled path. Nothing here is
 * persisted mid-step; the caller writes the final result back in one transaction.
 */
export function settle(bodies: PhysInput[]): SettleResult {
  if (!ready) throw new Error("initPhysics() must be awaited before settle()");

  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });

  // The island: a heightfield, static, matching terrain.ts's own grid exactly - "the
  // ground is solid and has slopes". The grid is
  // built once and cached there; only the WASM-side shape/rigid body are (cheaply)
  // rebuilt each settle() call, same as every other collider here.
  const grid = buildHeightGrid();
  const groundBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  world.createCollider(
    RAPIER.ColliderDesc.heightfield(grid.nrows, grid.ncols, grid.heights, { x: grid.scaleX, y: 1, z: grid.scaleZ })
      .setFriction(0.8)
      .setRestitution(0.05),
    groundBody,
  );

  // Scenery belongs to the world: trees and rocks are static colliders with no body row,
  // so they block bodies cleanly, cannot be pushed or removed, and never count against
  // any agent's object limit.
  for (const prop of terrainProps()) {
    const r = prop.colliderRadius;
    if (prop.kind === "tree") {
      const trunkH = 2.0 * prop.scale;
      world.createCollider(
        RAPIER.ColliderDesc.cylinder(trunkH / 2, r).setTranslation(prop.x, prop.y + trunkH / 2, prop.z).setFriction(0.7),
        groundBody,
      );
    } else {
      world.createCollider(
        RAPIER.ColliderDesc.ball(r).setTranslation(prop.x, prop.y + r * 0.45, prop.z).setFriction(0.8),
        groundBody,
      );
    }
  }

  const handles = new Map<number, RAPIER.RigidBody>();
  const rawPaths = new Map<number, PathPoint[]>();
  for (const b of bodies) {
    const desc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(b.x, b.y, b.z)
      .setLinvel(b.vx, b.vy, b.vz)
      .setCcdEnabled(true); // thin fast-falling boxes must not tunnel through the island

    if (b.kind === "agent" || b.kind === "sign") {
      // Agents and signs stay upright instead of tipping over on uneven ground.
      desc.lockRotations();
    } else if (b.kind === "sphere" || b.shape === "ball" || b.shape === "sphere") {
      // Gentle damping lets a ball roll freely down the hill and still come to rest on flat ground.
      desc.setLinearDamping(0.15).setAngularDamping(0.25);
    }

    const rb = world.createRigidBody(desc);
    let colliderDesc: RAPIER.ColliderDesc;
    const shape = b.shape ?? (b.kind === "sphere" ? "sphere" : null);
    if (b.kind === "agent") {
      const radius = Math.min(b.sizeX, b.sizeZ) / 2;
      const halfHeight = Math.max(0.05, b.sizeY / 2 - radius);
      colliderDesc = RAPIER.ColliderDesc.capsule(halfHeight, radius).setRestitution(0.0).setFriction(0.75);
    } else if (shape === "ball" || shape === "sphere") {
      const radius = Math.max(b.sizeX, b.sizeY, b.sizeZ) / 2;
      colliderDesc = RAPIER.ColliderDesc.ball(radius).setRestitution(0.22).setFriction(0.45);
    } else if (shape === "cylinder") {
      colliderDesc = RAPIER.ColliderDesc.cylinder(b.sizeY / 2, Math.max(b.sizeX, b.sizeZ) / 2).setRestitution(0.1).setFriction(0.8);
    } else if (shape === "cone") {
      colliderDesc = RAPIER.ColliderDesc.cone(b.sizeY / 2, Math.max(b.sizeX, b.sizeZ) / 2).setRestitution(0.1).setFriction(0.8);
    } else if (shape === "capsule") {
      const radius = Math.min(b.sizeX, b.sizeZ) / 2;
      const halfHeight = Math.max(0.05, b.sizeY / 2 - radius);
      colliderDesc = RAPIER.ColliderDesc.capsule(halfHeight, radius).setRestitution(0.1).setFriction(0.8);
    } else {
      colliderDesc = RAPIER.ColliderDesc.cuboid(b.sizeX / 2, b.sizeY / 2, b.sizeZ / 2).setRestitution(0.1).setFriction(0.8);
    }
    world.createCollider(colliderDesc, rb);
    handles.set(b.id, rb);
    rawPaths.set(b.id, [{ tMs: 0, x: b.x, y: b.y, z: b.z }]);
  }

  let step = 0;
  for (; step < PHYSICS_MAX_STEPS; step++) {
    world.step();
    let maxSpeed = 0;
    for (const rb of handles.values()) {
      const v = rb.linvel();
      maxSpeed = Math.max(maxSpeed, Math.abs(v.x), Math.abs(v.y), Math.abs(v.z));
    }
    const isLastStep = maxSpeed < PHYSICS_SETTLE_VELOCITY || step === PHYSICS_MAX_STEPS - 1;
    if ((step + 1) % PATH_SAMPLE_EVERY_N_STEPS === 0 || isLastStep) {
      const tMs = Math.round((step + 1) * PHYSICS_DT * 1000);
      for (const [id, rb] of handles) {
        const t = rb.translation();
        rawPaths.get(id)!.push({ tMs, x: t.x, y: t.y, z: t.z });
      }
    }
    if (maxSpeed < PHYSICS_SETTLE_VELOCITY) break;
  }

  const outputs = new Map<number, PhysOutput>();
  const paths = new Map<number, PathPoint[]>();
  for (const [id, rb] of handles) {
    const t = rb.translation();
    const v = rb.linvel();
    outputs.set(id, {
      id,
      x: t.x,
      y: t.y,
      z: t.z,
      vx: v.x,
      vy: v.y,
      vz: v.z,
      fell: t.y < FALL_RESPAWN_Y,
    });

    const raw = rawPaths.get(id)!;
    const first = raw[0];
    const last = raw[raw.length - 1];
    // A body at rest still gets re-simulated from scratch every action (gravity is
    // applied, contact resolves within a step or two) and ends up a hair off its exact
    // starting point even though nothing "moved" in any visible sense - MOVED_EPSILON
    // filters out that settling jitter so stationary bodies aren't recorded as moved.
    const moved = Math.hypot(last.x - first.x, last.y - first.y, last.z - first.z) > MOVED_EPSILON;
    if (moved) paths.set(id, simplifyPath(raw));
  }

  world.free();
  return { outputs, paths };
}
