// Viewer-only gentle motion.
// Pure visual sugar: never touches physics, server state, agent pictures (render.html),
// or top-level body wrapper transforms (bodyIdToObject) used by replay path playback.
//
// A design declares motion on any part via glTF node/mesh `extras.motion` (loaded by
// Three.js GLTFLoader onto `object.userData.motion`). Invalid or unknown specs are
// ignored silently so malformed designs stand still without any error.

import * as THREE from "three";

const VALID_AXES = new Set(["x", "y", "z"]);
const AXIS_VECTORS = {
  x: new THREE.Vector3(1, 0, 0),
  y: new THREE.Vector3(0, 1, 0),
  z: new THREE.Vector3(0, 0, 1),
};
const _deltaQuat = new THREE.Quaternion();

export const MAX_FLASH_HZ = 3;

const FLICKER_SLOW_MULT = 2.1;
const FLICKER_FAST_MULT = 4.7;
const SHIMMER_FAST_MULT = 1.73;

// Every speed limit keeps the fastest harmonic strictly under MAX_FLASH_HZ (3 Hz)
// for photosensitive safety:
// - flicker: 3.5 * 4.7 / (2*pi) ~= 2.62 Hz < 3 Hz
// - shimmer: 8 * 1.73 / (2*pi)  ~= 2.20 Hz < 3 Hz
// - bob/sway: 10 / (2*pi)       ~= 1.59 Hz < 3 Hz
// - spin: 6 / (2*pi)            ~= 0.95 Hz < 3 Hz
export const MOTION_LIMITS = {
  spin: { maxSpeed: 6 },
  bob: { maxAmount: 2, maxSpeed: 10 },
  sway: { maxAmount: 1.5, maxSpeed: 10 },
  shimmer: { maxSpeed: 8 },
  flicker: { maxAmount: 0.5, maxSpeed: 3.5 },
};
const LIMITS = MOTION_LIMITS;

export function maxMotionFrequencyHz(spec) {
  if (!spec || typeof spec !== "object") return 0;
  const twoPi = Math.PI * 2;
  if (spec.kind === "flicker") return (Math.abs(spec.speed) * FLICKER_FAST_MULT) / twoPi;
  if (spec.kind === "shimmer") return (Math.abs(spec.speed) * SHIMMER_FAST_MULT) / twoPi;
  if (spec.kind === "bob" || spec.kind === "sway" || spec.kind === "spin") return Math.abs(spec.speed) / twoPi;
  return 0;
}

function parseFinite(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseAxis(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  if (typeof raw !== "string") return null;
  const a = raw.trim().toLowerCase();
  return VALID_AXES.has(a) ? a : null;
}

/**
 * Parses and validates a design part's `motion` setting (string shorthand or plain object).
 * Returns a normalized spec or `null` if missing/invalid (never throws).
 *
 * Shorthand forms:
 *   "spin [x|y|z] [speed]"        default: axis "y", speed 0.4 rad/s
 *   "bob [height] [speed]"        default: amount 0.08, speed 1.2 rad/s
 *   "sway [x|y|z] [angle] [speed]" default: axis "z", amount 0.08 rad, speed 1.2 rad/s
 *   "shimmer [speed]"             default: speed 1.5
 *   "flicker [amount] [speed]"    default: amount 0.12, speed 2.0 (capped under 3 flashes/s)
 */
export function parseMotionSpec(raw) {
  if (raw == null) return null;

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parts = trimmed.split(/\s+/);
    const kind = parts[0].toLowerCase();
    const rest = parts.slice(1);

    if (kind === "spin") {
      if (rest.length > 2) return null;
      let axis = "y";
      let speed = 0.4;
      if (rest.length === 1) {
        if (VALID_AXES.has(rest[0].toLowerCase())) {
          axis = rest[0].toLowerCase();
        } else {
          const n = parseFinite(rest[0]);
          if (n == null) return null;
          speed = n;
        }
      } else if (rest.length === 2) {
        const a = parseAxis(rest[0], null);
        const n = parseFinite(rest[1]);
        if (!a || n == null) return null;
        axis = a;
        speed = n;
      }
      if (speed === 0 || Math.abs(speed) > LIMITS.spin.maxSpeed) return null;
      return { kind: "spin", axis, speed };
    }

    if (kind === "bob") {
      if (rest.length > 2) return null;
      const amount = rest.length >= 1 ? parseFinite(rest[0]) : 0.08;
      const speed = rest.length >= 2 ? parseFinite(rest[1]) : 1.2;
      if (amount == null || speed == null) return null;
      if (amount <= 0 || amount > LIMITS.bob.maxAmount) return null;
      if (speed <= 0 || speed > LIMITS.bob.maxSpeed) return null;
      return { kind: "bob", amount, speed };
    }

    if (kind === "sway") {
      if (rest.length > 3) return null;
      let axis = "z";
      let idx = 0;
      if (rest.length >= 1 && VALID_AXES.has(rest[0].toLowerCase())) {
        axis = rest[0].toLowerCase();
        idx = 1;
      }
      const nums = rest.slice(idx);
      if (nums.length > 2) return null;
      const amount = nums.length >= 1 ? parseFinite(nums[0]) : 0.08;
      const speed = nums.length >= 2 ? parseFinite(nums[1]) : 1.2;
      if (amount == null || speed == null) return null;
      if (amount <= 0 || amount > LIMITS.sway.maxAmount) return null;
      if (speed <= 0 || speed > LIMITS.sway.maxSpeed) return null;
      return { kind: "sway", axis, amount, speed };
    }

    if (kind === "shimmer") {
      if (rest.length > 1) return null;
      const speed = rest.length === 1 ? parseFinite(rest[0]) : 1.5;
      if (speed == null || speed <= 0 || speed > LIMITS.shimmer.maxSpeed) return null;
      return { kind: "shimmer", speed };
    }

    if (kind === "flicker") {
      if (rest.length > 2) return null;
      const amount = rest.length >= 1 ? parseFinite(rest[0]) : 0.12;
      const speed = rest.length >= 2 ? parseFinite(rest[1]) : 2.0;
      if (amount == null || speed == null) return null;
      if (amount <= 0 || amount > LIMITS.flicker.maxAmount) return null;
      if (speed <= 0 || speed > LIMITS.flicker.maxSpeed) return null;
      return { kind: "flicker", amount, speed };
    }

    return null;
  }

  if (typeof raw === "object" && !Array.isArray(raw)) {
    const rawKind = raw.type ?? raw.kind;
    if (typeof rawKind !== "string") return null;
    const kind = rawKind.trim().toLowerCase();

    if (kind === "spin") {
      const axis = parseAxis(raw.axis, "y");
      const speed = raw.speed == null ? 0.4 : parseFinite(raw.speed);
      if (!axis || speed == null || speed === 0 || Math.abs(speed) > LIMITS.spin.maxSpeed) return null;
      return { kind: "spin", axis, speed };
    }

    if (kind === "bob") {
      const rawAmt = raw.height ?? raw.amount;
      const amount = rawAmt == null ? 0.08 : parseFinite(rawAmt);
      const speed = raw.speed == null ? 1.2 : parseFinite(raw.speed);
      if (amount == null || speed == null) return null;
      if (amount <= 0 || amount > LIMITS.bob.maxAmount) return null;
      if (speed <= 0 || speed > LIMITS.bob.maxSpeed) return null;
      return { kind: "bob", amount, speed };
    }

    if (kind === "sway") {
      const axis = parseAxis(raw.axis, "z");
      const rawAmt = raw.angle ?? raw.amount;
      const amount = rawAmt == null ? 0.08 : parseFinite(rawAmt);
      const speed = raw.speed == null ? 1.2 : parseFinite(raw.speed);
      if (!axis || amount == null || speed == null) return null;
      if (amount <= 0 || amount > LIMITS.sway.maxAmount) return null;
      if (speed <= 0 || speed > LIMITS.sway.maxSpeed) return null;
      return { kind: "sway", axis, amount, speed };
    }

    if (kind === "shimmer") {
      const speed = raw.speed == null ? 1.5 : parseFinite(raw.speed);
      if (speed == null || speed <= 0 || speed > LIMITS.shimmer.maxSpeed) return null;
      return { kind: "shimmer", speed };
    }

    if (kind === "flicker") {
      const amount = raw.amount == null ? 0.12 : parseFinite(raw.amount);
      const speed = raw.speed == null ? 2.0 : parseFinite(raw.speed);
      if (amount == null || speed == null) return null;
      if (amount <= 0 || amount > LIMITS.flicker.maxAmount) return null;
      if (speed <= 0 || speed > LIMITS.flicker.maxSpeed) return null;
      return { kind: "flicker", amount, speed };
    }

    return null;
  }

  return null;
}

/** True for warm lantern/campfire/bonfire/beacon colors (amber, gold, orange, red). */
export function isWarmLightColor(hex) {
  if (typeof hex !== "string") return false;
  const s = hex.trim().replace(/^#/, "");
  let r, g, b;
  if (s.length === 3 && /^[0-9a-fA-F]{3}$/.test(s)) {
    r = parseInt(s[0] + s[0], 16) / 255;
    g = parseInt(s[1] + s[1], 16) / 255;
    b = parseInt(s[2] + s[2], 16) / 255;
  } else if (s.length === 6 && /^[0-9a-fA-F]{6}$/.test(s)) {
    r = parseInt(s.slice(0, 2), 16) / 255;
    g = parseInt(s.slice(2, 4), 16) / 255;
    b = parseInt(s.slice(4, 6), 16) / 255;
  } else {
    return false;
  }
  return r >= 0.55 && r > b * 1.15 && r >= g * 0.85;
}

function deterministicPhase(seed) {
  const n = typeof seed === "number" && Number.isFinite(seed) ? seed : 0;
  return (((n * 1.61803398875) % 1) + 1) % 1 * Math.PI * 2;
}

function cloneMaterialsForNode(node) {
  const mats = [];
  node.traverse((child) => {
    if (!child.isMesh || !child.material) return;
    if (Array.isArray(child.material)) {
      child.material = child.material.map((m) => (m && typeof m.clone === "function" ? m.clone() : m));
      for (const m of child.material) {
        if (m) mats.push(m);
      }
    } else if (typeof child.material.clone === "function") {
      child.material = child.material.clone();
      mats.push(child.material);
    }
  });
  return mats;
}

function captureMaterialBase(mat) {
  return {
    mat,
    opacity: typeof mat.opacity === "number" ? mat.opacity : 1,
    roughness: typeof mat.roughness === "number" ? mat.roughness : null,
    emissiveIntensity: typeof mat.emissiveIntensity === "number" ? mat.emissiveIntensity : null,
    hasEmissive: mat.emissive && typeof mat.emissive.setRGB === "function",
    emissiveR: mat.emissive ? mat.emissive.r : 0,
    emissiveG: mat.emissive ? mat.emissive.g : 0,
    emissiveB: mat.emissive ? mat.emissive.b : 0,
    colorR: mat.color ? mat.color.r : 0.7,
    colorG: mat.color ? mat.color.g : 0.85,
    colorB: mat.color ? mat.color.b : 1.0,
  };
}

function restoreMaterialBase(b) {
  if (typeof b.mat.opacity === "number") b.mat.opacity = b.opacity;
  if (b.roughness != null) b.mat.roughness = b.roughness;
  if (b.emissiveIntensity != null) b.mat.emissiveIntensity = b.emissiveIntensity;
  if (b.hasEmissive) b.mat.emissive.setRGB(b.emissiveR, b.emissiveG, b.emissiveB);
}

/**
 * Creates a lightweight per-scene motion controller.
 * Nothing moves unless `update(elapsedSec)` is called (so render.html stays 100% static).
 * `reset()` restores every animated part, pond surface, and light to its exact t=0 rest pose.
 */
export function createMotionController() {
  const partBindings = [];
  const pondTargets = [];
  const glowTargets = [];
  const pointLightSlots = [];

  function registerDesignParts(rootObject, bodyId) {
    if (!rootObject) return;
    const basePhase = deterministicPhase(bodyId);
    let partIndex = 0;

    rootObject.traverse((node) => {
      let raw;
      try {
        raw = node.userData?.motion;
      } catch {
        return;
      }
      if (raw === undefined) return;
      const spec = parseMotionSpec(raw);
      if (!spec) return;

      const phase = basePhase + partIndex * 1.13;
      partIndex++;

      if (spec.kind === "spin") {
        partBindings.push({
          kind: "spin",
          node,
          axisVec: AXIS_VECTORS[spec.axis],
          speed: spec.speed,
          baseQuat: node.quaternion.clone(),
        });
      } else if (spec.kind === "bob") {
        partBindings.push({
          kind: "bob",
          node,
          amount: spec.amount,
          speed: spec.speed,
          phase,
          baseY: node.position.y,
        });
      } else if (spec.kind === "sway") {
        partBindings.push({
          kind: "sway",
          node,
          axisVec: AXIS_VECTORS[spec.axis],
          amount: spec.amount,
          speed: spec.speed,
          phase,
          baseQuat: node.quaternion.clone(),
        });
      } else if (spec.kind === "shimmer") {
        const mats = cloneMaterialsForNode(node).map(captureMaterialBase);
        partBindings.push({
          kind: "shimmer",
          node,
          speed: spec.speed,
          phase,
          baseY: node.position.y,
          mats,
        });
      } else if (spec.kind === "flicker") {
        const mats = cloneMaterialsForNode(node).map(captureMaterialBase);
        partBindings.push({
          kind: "flicker",
          node,
          amount: spec.amount,
          speed: spec.speed,
          phase,
          baseScaleX: node.scale.x,
          baseScaleY: node.scale.y,
          baseScaleZ: node.scale.z,
          mats,
        });
      }
    });
  }

  function registerPondWater(waterMesh, waterMat, shimmerTint) {
    if (!waterMesh || !waterMat) return;
    pondTargets.push({
      mesh: waterMesh,
      mat: waterMat,
      baseY: waterMesh.position.y,
      baseRoughness: waterMat.roughness,
      baseOpacity: waterMat.opacity,
      baseEmissiveR: waterMat.emissive ? waterMat.emissive.r : 0,
      baseEmissiveG: waterMat.emissive ? waterMat.emissive.g : 0,
      baseEmissiveB: waterMat.emissive ? waterMat.emissive.b : 0,
      baseEmissiveIntensity: waterMat.emissiveIntensity ?? 1,
      tintR: shimmerTint ? shimmerTint.r : 0.45,
      tintG: shimmerTint ? shimmerTint.g : 0.72,
      tintB: shimmerTint ? shimmerTint.b : 0.9,
    });
  }

  function registerWarmGlow(glowGroup, coreMesh, haloMesh, bodyId, colorHex) {
    if (!isWarmLightColor(colorHex)) return;
    glowTargets.push({
      group: glowGroup,
      core: coreMesh,
      halo: haloMesh,
      phase: deterministicPhase(bodyId),
      baseCoreScale: coreMesh.scale.x,
      baseHaloScale: haloMesh.scale.x,
      baseCoreOpacity: coreMesh.material.opacity,
      baseHaloOpacity: haloMesh.material.opacity,
    });
  }

  function registerPointLightSlot(pointLight, baseIntensity, bodyId, colorHex) {
    const slot = {
      light: pointLight,
      baseIntensity,
      phase: deterministicPhase(bodyId),
      isWarm: isWarmLightColor(colorHex),
    };
    pointLightSlots.push(slot);
    return slot;
  }

  function updatePointLightSlot(index, baseIntensity, bodyId, colorHex) {
    const slot = pointLightSlots[index];
    if (!slot) return;
    slot.baseIntensity = baseIntensity;
    slot.phase = deterministicPhase(bodyId);
    slot.isWarm = isWarmLightColor(colorHex);
  }

  function update(elapsed) {
    if (!Number.isFinite(elapsed)) return;

    for (let i = 0; i < partBindings.length; i++) {
      const b = partBindings[i];
      if (b.kind === "spin") {
        _deltaQuat.setFromAxisAngle(b.axisVec, elapsed * b.speed);
        b.node.quaternion.copy(b.baseQuat).multiply(_deltaQuat);
      } else if (b.kind === "bob") {
        b.node.position.y = b.baseY + Math.sin(elapsed * b.speed + b.phase) * b.amount;
      } else if (b.kind === "sway") {
        _deltaQuat.setFromAxisAngle(b.axisVec, Math.sin(elapsed * b.speed + b.phase) * b.amount);
        b.node.quaternion.copy(b.baseQuat).multiply(_deltaQuat);
      } else if (b.kind === "shimmer") {
        const w1 = Math.sin(elapsed * b.speed + b.phase);
        const w2 = Math.sin(elapsed * b.speed * SHIMMER_FAST_MULT + b.phase * 1.4);
        const wave = 0.5 + 0.5 * (0.65 * w1 + 0.35 * w2);
        b.node.position.y = b.baseY + w1 * 0.012;
        for (let j = 0; j < b.mats.length; j++) {
          const m = b.mats[j];
          if (m.roughness != null) {
            m.mat.roughness = Math.max(0.04, Math.min(1, m.roughness - 0.06 + wave * 0.12));
          }
          if (typeof m.mat.opacity === "number" && m.mat.transparent) {
            m.mat.opacity = Math.max(0.2, Math.min(1, m.opacity + (wave - 0.5) * 0.14));
          }
          if (m.hasEmissive && m.emissiveIntensity != null) {
            const lift = wave * 0.16;
            m.mat.emissive.setRGB(
              Math.min(1, m.emissiveR + m.colorR * lift),
              Math.min(1, m.emissiveG + m.colorG * lift),
              Math.min(1, m.emissiveB + m.colorB * lift),
            );
          }
        }
      } else if (b.kind === "flicker") {
        const f =
          0.6 * Math.sin(elapsed * b.speed * FLICKER_SLOW_MULT + b.phase) +
          0.4 * Math.sin(elapsed * b.speed * FLICKER_FAST_MULT + b.phase * 2.3);
        const scale = 1 + f * b.amount * 0.35;
        b.node.scale.set(b.baseScaleX * scale, b.baseScaleY * (1 + f * b.amount * 0.5), b.baseScaleZ * scale);
        for (let j = 0; j < b.mats.length; j++) {
          const m = b.mats[j];
          if (m.hasEmissive && m.emissiveIntensity != null) {
            const boost = Math.max(0, 0.5 + 0.5 * f) * b.amount * 1.4;
            m.mat.emissive.setRGB(
              Math.min(1, m.emissiveR + m.colorR * boost),
              Math.min(1, m.emissiveG + m.colorG * boost),
              Math.min(1, m.emissiveB + m.colorB * boost),
            );
          }
        }
      }
    }

    for (let i = 0; i < pondTargets.length; i++) {
      const p = pondTargets[i];
      const w1 = Math.sin(elapsed * 1.15);
      const w2 = Math.sin(elapsed * 2.05 + 1.1);
      const shimmer = 0.5 + 0.5 * (0.6 * w1 + 0.4 * w2);
      p.mesh.position.y = p.baseY + w1 * 0.015;
      p.mat.roughness = Math.max(0.05, p.baseRoughness - 0.05 + shimmer * 0.11);
      p.mat.opacity = Math.max(0.45, Math.min(0.85, p.baseOpacity + (shimmer - 0.5) * 0.09));
      if (p.mat.emissive) {
        const glow = shimmer * 0.12;
        p.mat.emissive.setRGB(
          p.baseEmissiveR + p.tintR * glow,
          p.baseEmissiveG + p.tintG * glow,
          p.baseEmissiveB + p.tintB * glow,
        );
      }
    }

    for (let i = 0; i < glowTargets.length; i++) {
      const g = glowTargets[i];
      const f = 0.62 * Math.sin(elapsed * 5.3 + g.phase) + 0.38 * Math.sin(elapsed * 11.7 + g.phase * 2.1);
      g.core.scale.setScalar(g.baseCoreScale * (1 + f * 0.04));
      g.halo.scale.setScalar(g.baseHaloScale * (1 + f * 0.065));
      g.core.material.opacity = Math.max(0.1, Math.min(1, g.baseCoreOpacity * (1 + f * 0.05)));
      g.halo.material.opacity = Math.max(0.05, Math.min(0.95, g.baseHaloOpacity * (1 + f * 0.09)));
    }

    for (let i = 0; i < pointLightSlots.length; i++) {
      const s = pointLightSlots[i];
      if (!s.isWarm) continue;
      const f = 0.62 * Math.sin(elapsed * 5.3 + s.phase) + 0.38 * Math.sin(elapsed * 11.7 + s.phase * 2.1);
      s.light.intensity = s.baseIntensity * (1 + f * 0.075);
    }
  }

  function reset() {
    for (let i = 0; i < partBindings.length; i++) {
      const b = partBindings[i];
      if (b.kind === "spin" || b.kind === "sway") {
        b.node.quaternion.copy(b.baseQuat);
      } else if (b.kind === "bob") {
        b.node.position.y = b.baseY;
      } else if (b.kind === "shimmer") {
        b.node.position.y = b.baseY;
        for (let j = 0; j < b.mats.length; j++) restoreMaterialBase(b.mats[j]);
      } else if (b.kind === "flicker") {
        b.node.scale.set(b.baseScaleX, b.baseScaleY, b.baseScaleZ);
        for (let j = 0; j < b.mats.length; j++) restoreMaterialBase(b.mats[j]);
      }
    }

    for (let i = 0; i < pondTargets.length; i++) {
      const p = pondTargets[i];
      p.mesh.position.y = p.baseY;
      p.mat.roughness = p.baseRoughness;
      p.mat.opacity = p.baseOpacity;
      if (p.mat.emissive) {
        p.mat.emissive.setRGB(p.baseEmissiveR, p.baseEmissiveG, p.baseEmissiveB);
      }
      if (typeof p.mat.emissiveIntensity === "number") {
        p.mat.emissiveIntensity = p.baseEmissiveIntensity;
      }
    }

    for (let i = 0; i < glowTargets.length; i++) {
      const g = glowTargets[i];
      g.core.scale.setScalar(g.baseCoreScale);
      g.halo.scale.setScalar(g.baseHaloScale);
      g.core.material.opacity = g.baseCoreOpacity;
      g.halo.material.opacity = g.baseHaloOpacity;
    }

    for (let i = 0; i < pointLightSlots.length; i++) {
      const s = pointLightSlots[i];
      s.light.intensity = s.baseIntensity;
    }
  }

  function stats() {
    return {
      animatedParts: partBindings.length,
      pondTargets: pondTargets.length,
      warmGlows: glowTargets.length,
      warmPointLights: pointLightSlots.filter((s) => s.isWarm).length,
    };
  }

  return {
    registerDesignParts,
    registerPondWater,
    registerWarmGlow,
    registerPointLightSlot,
    updatePointLightSlot,
    update,
    reset,
    stats,
  };
}
