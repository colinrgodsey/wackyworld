// Shared three.js scene builder. Used by both the live viewer (index.html) and the
// single-shot render page (render.html) that puppeteer screenshots for `world look` -
// the server draws the picture from the same page the viewer opens, so everyone sees
// the same world.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { createMotionController } from "/motion.js";

const loader = new GLTFLoader();
const gltfCache = new Map();
const terrainCache = new Map();

// Hard cap on simultaneous real Three.js PointLights.
// Matches MAX_REAL_LIGHTS in src/config.ts; extra light-carrying models still get a cheap
// emissive glow orb + halo without adding per-fragment lighting cost on phones/SwiftShader.
export const MAX_REAL_LIGHTS = 8;
export const DAYTIME_WORLD_TIME = 0.5;

export function normalizeWorldTime(t) {
  if (typeof t !== "number" || !Number.isFinite(t)) return DAYTIME_WORLD_TIME;
  const wrapped = ((t % 1) + 1) % 1;
  return wrapped >= 1 ? 0 : wrapped;
}

export function timeOfDayLabel(worldTime) {
  const t = normalizeWorldTime(worldTime);
  if (t >= 0.15 && t < 0.35) return "morning";
  if (t >= 0.35 && t < 0.65) return "daytime";
  if (t >= 0.65 && t < 0.85) return "evening";
  return "night";
}

// Four handcrafted sky/lighting keyframes around the day cycle [0, 1).
// Daytime (0.50) reproduces the exact pre-day/night sunlit island look, with nightGlow = 0
// so old daytime recordings replay identically with zero extra PointLight cost.
const LIGHTING_KEYFRAMES = [
  {
    t: 0.0, // night - moonlit starry sky, dark yet clearly readable
    sunPos: new THREE.Vector3(-56, 68, -42),
    zenith: new THREE.Color(0x091329),
    midSky: new THREE.Color(0x122347),
    horizon: new THREE.Color(0x213966),
    below: new THREE.Color(0x101b33),
    deepBelow: new THREE.Color(0x080e1c),
    discColor: new THREE.Color(0xe4efff),
    discGlow: 0.16,
    stars: 1.0,
    bg: new THREE.Color(0x122347),
    fogColor: new THREE.Color(0x1a2d50),
    fogDensity: 0.0017,
    cloudColor: new THREE.Color(0x4b6082),
    hemiSky: new THREE.Color(0x6086c4),
    hemiGround: new THREE.Color(0x28374a),
    hemiIntensity: 0.56,
    keyColor: new THREE.Color(0xb0ccf5),
    keyIntensity: 0.62,
    underBounceColor: new THREE.Color(0x3f5880),
    underBounceIntensity: 0.38,
    underFillColor: new THREE.Color(0x2c3e5c),
    underFillIntensity: 0.24,
    nightGlow: 1.0,
  },
  {
    t: 0.25, // morning - crisp rosy-gold dawn
    sunPos: new THREE.Vector3(94, 24, -30),
    zenith: new THREE.Color(0x3561ad),
    midSky: new THREE.Color(0x95addb),
    horizon: new THREE.Color(0xffc499),
    below: new THREE.Color(0x6d708e),
    deepBelow: new THREE.Color(0x39405c),
    discColor: new THREE.Color(0xffe4ab),
    discGlow: 0.28,
    stars: 0.12,
    bg: new THREE.Color(0x8ca8d6),
    fogColor: new THREE.Color(0xe2baa5),
    fogDensity: 0.0015,
    cloudColor: new THREE.Color(0xffe7d6),
    hemiSky: new THREE.Color(0xffd2b0),
    hemiGround: new THREE.Color(0x4f5c4a),
    hemiIntensity: 0.64,
    keyColor: new THREE.Color(0xffc88e),
    keyIntensity: 1.24,
    underBounceColor: new THREE.Color(0x8ea2c2),
    underBounceIntensity: 0.48,
    underFillColor: new THREE.Color(0x677a96),
    underFillIntensity: 0.26,
    nightGlow: 0.35,
  },
  {
    t: 0.5, // daytime - exact original sunlit noon look
    sunPos: new THREE.Vector3(62, 78, 48),
    zenith: new THREE.Color(0x3a82d4),
    midSky: new THREE.Color(0x8bc9f5),
    horizon: new THREE.Color(0xe6f2fa),
    below: new THREE.Color(0x7c97b5),
    deepBelow: new THREE.Color(0x4a5e78),
    discColor: new THREE.Color(0xfff6dc),
    discGlow: 0.22,
    stars: 0.0,
    bg: new THREE.Color(0x87c6f2),
    fogColor: new THREE.Color(0xcfe6f7),
    fogDensity: 0.0014,
    cloudColor: new THREE.Color(0xf6f9fc),
    hemiSky: new THREE.Color(0xbbe0ff),
    hemiGround: new THREE.Color(0x5c6d49),
    hemiIntensity: 0.72,
    keyColor: new THREE.Color(0xfff4df),
    keyIntensity: 1.55,
    underBounceColor: new THREE.Color(0xa8c8e8),
    underBounceIntensity: 0.72,
    underFillColor: new THREE.Color(0x88a2be),
    underFillIntensity: 0.35,
    nightGlow: 0.0,
  },
  {
    t: 0.75, // evening - golden-amber sunset with warm lanterns lighting up
    sunPos: new THREE.Vector3(-95, 22, 34),
    zenith: new THREE.Color(0x283d75),
    midSky: new THREE.Color(0xb86c68),
    horizon: new THREE.Color(0xff9e58),
    below: new THREE.Color(0x4d4366),
    deepBelow: new THREE.Color(0x25253c),
    discColor: new THREE.Color(0xffcf86),
    discGlow: 0.32,
    stars: 0.25,
    bg: new THREE.Color(0x7d5d75),
    fogColor: new THREE.Color(0xc98878),
    fogDensity: 0.0016,
    cloudColor: new THREE.Color(0xf0b395),
    hemiSky: new THREE.Color(0xf0a584),
    hemiGround: new THREE.Color(0x423d4a),
    hemiIntensity: 0.56,
    keyColor: new THREE.Color(0xffab66),
    keyIntensity: 1.16,
    underBounceColor: new THREE.Color(0x7a6a8a),
    underBounceIntensity: 0.4,
    underFillColor: new THREE.Color(0x554b68),
    underFillIntensity: 0.22,
    nightGlow: 0.8,
  },
];

function lerpNum(a, b, f) {
  return a + (b - a) * f;
}

export function computeLightingProfile(worldTime) {
  const t = normalizeWorldTime(worldTime);
  const kfs = LIGHTING_KEYFRAMES;
  let a = kfs[kfs.length - 1];
  let b = kfs[0];
  let span = 1 - a.t;
  let delta = t >= a.t ? t - a.t : 1 - a.t + t;
  for (let i = 0; i < kfs.length - 1; i++) {
    if (t >= kfs[i].t && t <= kfs[i + 1].t) {
      a = kfs[i];
      b = kfs[i + 1];
      span = b.t - a.t;
      delta = t - a.t;
      break;
    }
  }
  const f = span > 0 ? Math.max(0, Math.min(1, delta / span)) : 0;
  const sunPos = a.sunPos.clone().lerp(b.sunPos, f);
  // Keep the celestial light source cleanly above the horizon even mid-interpolation.
  if (sunPos.y < 18) sunPos.y = 18;
  return {
    worldTime: t,
    timeOfDay: timeOfDayLabel(t),
    sunPos,
    zenith: a.zenith.clone().lerp(b.zenith, f),
    midSky: a.midSky.clone().lerp(b.midSky, f),
    horizon: a.horizon.clone().lerp(b.horizon, f),
    below: a.below.clone().lerp(b.below, f),
    deepBelow: a.deepBelow.clone().lerp(b.deepBelow, f),
    discColor: a.discColor.clone().lerp(b.discColor, f),
    discGlow: lerpNum(a.discGlow, b.discGlow, f),
    stars: lerpNum(a.stars, b.stars, f),
    bg: a.bg.clone().lerp(b.bg, f),
    fogColor: a.fogColor.clone().lerp(b.fogColor, f),
    fogDensity: lerpNum(a.fogDensity, b.fogDensity, f),
    cloudColor: a.cloudColor.clone().lerp(b.cloudColor, f),
    hemiSky: a.hemiSky.clone().lerp(b.hemiSky, f),
    hemiGround: a.hemiGround.clone().lerp(b.hemiGround, f),
    hemiIntensity: lerpNum(a.hemiIntensity, b.hemiIntensity, f),
    keyColor: a.keyColor.clone().lerp(b.keyColor, f),
    keyIntensity: lerpNum(a.keyIntensity, b.keyIntensity, f),
    underBounceColor: a.underBounceColor.clone().lerp(b.underBounceColor, f),
    underBounceIntensity: lerpNum(a.underBounceIntensity, b.underBounceIntensity, f),
    underFillColor: a.underFillColor.clone().lerp(b.underFillColor, f),
    underFillIntensity: lerpNum(a.underFillIntensity, b.underFillIntensity, f),
    nightGlow: lerpNum(a.nightGlow, b.nightGlow, f),
  };
}

async function loadGltf(url) {
  if (!gltfCache.has(url)) {
    gltfCache.set(
      url,
      new Promise((resolve, reject) => loader.load(url, resolve, undefined, reject)),
    );
  }
  return gltfCache.get(url);
}

export async function fetchScene() {
  const res = await fetch("/api/scene");
  if (!res.ok) throw new Error(`scene fetch failed: ${res.status}`);
  return res.json();
}

export async function fetchTerrain(version) {
  const key = version == null ? "latest" : String(version);
  if (!terrainCache.has(key)) {
    const qs = version == null ? "" : `?version=${encodeURIComponent(version)}`;
    terrainCache.set(
      key,
      fetch(`/api/terrain${qs}`).then((res) => {
        if (!res.ok) throw new Error(`terrain fetch failed: ${res.status}`);
        return res.json();
      }),
    );
  }
  return terrainCache.get(key);
}

function buildIndexedGeometry(meshData) {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.Float32BufferAttribute(meshData.positions, 3));
  geom.setAttribute("color", new THREE.Float32BufferAttribute(meshData.colors, 3));
  geom.setIndex(meshData.indices);
  geom.computeVertexNormals();
  return geom;
}

function buildSkyDome(profile) {
  const sunDir = profile.sunPos.clone().normalize();
  const skyGeo = new THREE.SphereGeometry(420, 24, 16);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uSunDir: { value: sunDir },
      uZenith: { value: profile.zenith },
      uMidSky: { value: profile.midSky },
      uHorizon: { value: profile.horizon },
      uBelow: { value: profile.below },
      uDeepBelow: { value: profile.deepBelow },
      uSunColor: { value: profile.discColor },
      uDiscGlow: { value: profile.discGlow },
      uStars: { value: profile.stars },
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uSunDir;
      uniform vec3 uZenith;
      uniform vec3 uMidSky;
      uniform vec3 uHorizon;
      uniform vec3 uBelow;
      uniform vec3 uDeepBelow;
      uniform vec3 uSunColor;
      uniform float uDiscGlow;
      uniform float uStars;
      varying vec3 vDir;
      float hash31(vec3 p) {
        p = fract(p * vec3(443.8975, 397.2973, 491.1871));
        p += dot(p, p.yzx + 19.19);
        return fract((p.x + p.y) * p.z);
      }
      void main() {
        vec3 d = normalize(vDir);
        float h = d.y;
        vec3 col;
        if (h >= 0.0) {
          vec3 low = mix(uHorizon, uMidSky, smoothstep(0.0, 0.28, h));
          col = mix(low, uZenith, smoothstep(0.22, 0.85, h));
        } else {
          vec3 upperBelow = mix(uHorizon, uBelow, smoothstep(0.0, 0.25, -h));
          col = mix(upperBelow, uDeepBelow, smoothstep(0.20, 0.85, -h));
        }
        float sunDot = max(dot(d, uSunDir), 0.0);
        // Subtle procedural stars at night/twilight - zero extra geometry or draw calls.
        if (uStars > 0.01 && h > 0.05) {
          vec3 cell = floor(d * 115.0);
          float rnd = hash31(cell);
          if (rnd > 0.986) {
            vec3 local = fract(d * 115.0) - 0.5;
            float dist = length(local);
            float star = smoothstep(0.32, 0.04, dist) * smoothstep(0.05, 0.24, h);
            float brightness = mix(0.55, 1.0, fract(rnd * 73.1));
            col += vec3(0.86, 0.92, 1.0) * star * brightness * uStars * (1.0 - smoothstep(0.96, 0.995, sunDot));
          }
        }
        // Atmospheric glow + crisp sun/moon disc in the sky.
        col += uSunColor * pow(sunDot, 12.0) * uDiscGlow;
        col = mix(col, uSunColor, smoothstep(0.9965, 0.9992, sunDot));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  return new THREE.Mesh(skyGeo, skyMat);
}

// Sparse low-poly clouds far outside the island for floating-island depth and scale.
function buildClouds(profile) {
  const group = new THREE.Group();
  const mat = new THREE.MeshLambertMaterial({ color: profile.cloudColor, flatShading: true });
  const puffGeo = new THREE.IcosahedronGeometry(1, 1);
  const clusters = [
    { x: -135, y: 42, z: -110, s: 10 },
    { x: 140, y: 48, z: -95, s: 12 },
    { x: 155, y: 36, z: 105, s: 11 },
    { x: -120, y: 52, z: 130, s: 9 },
    { x: 15, y: 58, z: -165, s: 13 },
    { x: -165, y: 34, z: 12, s: 10 },
    // Two distant lower cloud wisps below the horizon to accentuate the floating island.
    { x: -95, y: -22, z: -105, s: 9 },
    { x: 105, y: -26, z: 92, s: 10 },
  ];
  const offsets = [
    [0, 0, 0, 1.0, 0.55, 0.85],
    [1.05, -0.1, 0.25, 0.78, 0.48, 0.72],
    [-0.95, -0.12, -0.18, 0.74, 0.46, 0.68],
    [0.35, 0.22, -0.45, 0.65, 0.45, 0.62],
  ];
  for (const c of clusters) {
    const cg = new THREE.Group();
    cg.position.set(c.x, c.y, c.z);
    for (const [ox, oy, oz, sx, sy, sz] of offsets) {
      const m = new THREE.Mesh(puffGeo, mat);
      m.position.set(ox * c.s, oy * c.s, oz * c.s);
      m.scale.set(sx * c.s, sy * c.s, sz * c.s);
      cg.add(m);
    }
    group.add(cg);
  }
  return group;
}

// Shared low-poly scenery geometries & materials so building the island stays lean & fast.
const sceneryAssets = (() => {
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x6c4c32, roughness: 0.95, flatShading: true });
  const pineMats = [
    new THREE.MeshStandardMaterial({ color: 0x2d6232, roughness: 0.88, flatShading: true }),
    new THREE.MeshStandardMaterial({ color: 0x38743c, roughness: 0.88, flatShading: true }),
    new THREE.MeshStandardMaterial({ color: 0x478947, roughness: 0.86, flatShading: true }),
  ];
  const oakMats = [
    new THREE.MeshStandardMaterial({ color: 0x407b36, roughness: 0.88, flatShading: true }),
    new THREE.MeshStandardMaterial({ color: 0x528f40, roughness: 0.86, flatShading: true }),
    new THREE.MeshStandardMaterial({ color: 0x356b2e, roughness: 0.9, flatShading: true }),
  ];
  const rockMats = [
    new THREE.MeshStandardMaterial({ color: 0x6f757c, roughness: 0.95, flatShading: true }),
    new THREE.MeshStandardMaterial({ color: 0x7d8078, roughness: 0.94, flatShading: true }),
  ];
  const underRockMat = new THREE.MeshStandardMaterial({ color: 0x454a54, roughness: 0.96, flatShading: true });

  const pineTrunkGeo = new THREE.CylinderGeometry(0.14, 0.27, 1.9, 6);
  const pineCones = [
    new THREE.ConeGeometry(1.45, 2.3, 7),
    new THREE.ConeGeometry(1.15, 2.0, 7),
    new THREE.ConeGeometry(0.82, 1.7, 7),
  ];
  const oakTrunkGeo = new THREE.CylinderGeometry(0.18, 0.31, 2.1, 6);
  const oakCrownGeo = new THREE.IcosahedronGeometry(1.15, 0);
  const rockGeo = new THREE.DodecahedronGeometry(0.95, 0);
  return {
    trunkMat,
    pineMats,
    oakMats,
    rockMats,
    underRockMat,
    pineTrunkGeo,
    pineCones,
    oakTrunkGeo,
    oakCrownGeo,
    rockGeo,
  };
})();

function makeTreeMesh(variant) {
  const g = new THREE.Group();
  if (variant === 1) {
    // Low-poly broadleaf tree
    const trunk = new THREE.Mesh(sceneryAssets.oakTrunkGeo, sceneryAssets.trunkMat);
    trunk.position.y = 1.0;
    trunk.castShadow = true;
    trunk.receiveShadow = true;
    g.add(trunk);

    const puffs = [
      [0, 2.85, 0, 1.12, 0.95, 1.12, 0],
      [0.68, 2.45, 0.38, 0.78, 0.72, 0.78, 1],
      [-0.62, 2.52, -0.34, 0.82, 0.74, 0.82, 2],
    ];
    for (const [x, y, z, sx, sy, sz, mi] of puffs) {
      const m = new THREE.Mesh(sceneryAssets.oakCrownGeo, sceneryAssets.oakMats[mi]);
      m.position.set(x, y, z);
      m.scale.set(sx, sy, sz);
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
    }
  } else {
    // Tiered low-poly pine
    const trunk = new THREE.Mesh(sceneryAssets.pineTrunkGeo, sceneryAssets.trunkMat);
    trunk.position.y = 0.9;
    trunk.castShadow = true;
    trunk.receiveShadow = true;
    g.add(trunk);

    const tiers = [2.15, 3.25, 4.2];
    for (let i = 0; i < tiers.length; i++) {
      const cone = new THREE.Mesh(sceneryAssets.pineCones[i], sceneryAssets.pineMats[i]);
      cone.position.y = tiers[i];
      cone.rotation.y = i * 0.55;
      cone.castShadow = true;
      cone.receiveShadow = true;
      g.add(cone);
    }
  }
  return g;
}

function makeRockMesh(variant) {
  const m = new THREE.Mesh(sceneryAssets.rockGeo, sceneryAssets.rockMats[variant % sceneryAssets.rockMats.length]);
  if (variant === 1) {
    m.scale.set(1.2, 0.58, 0.95);
    m.position.y = 0.28;
  } else {
    m.scale.set(0.95, 0.85, 0.88);
    m.position.y = 0.42;
  }
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

function buildIslandGroup(terrain, motion, profile) {
  const group = new THREE.Group();

  const topMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.92,
    metalness: 0.0,
    flatShading: true,
  });
  const topMesh = new THREE.Mesh(buildIndexedGeometry(terrain.topMesh), topMat);
  topMesh.receiveShadow = true;
  topMesh.castShadow = true;
  group.add(topMesh);

  if (terrain.undersideMesh) {
    const underMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.96,
      metalness: 0.04,
      flatShading: true,
    });
    const underMesh = new THREE.Mesh(buildIndexedGeometry(terrain.undersideMesh), underMat);
    underMesh.receiveShadow = true;
    underMesh.castShadow = true;
    group.add(underMesh);
  }

  if (terrain.pondWaterMesh) {
    const waterMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.14,
      metalness: 0.08,
      transparent: true,
      opacity: 0.62,
      side: THREE.DoubleSide,
    });
    const waterMesh = new THREE.Mesh(buildIndexedGeometry(terrain.pondWaterMesh), waterMat);
    waterMesh.receiveShadow = true;
    group.add(waterMesh);
    motion?.registerPondWater(waterMesh, waterMat, profile?.discColor);
  }

  for (const prop of terrain.props || []) {
    const obj = prop.kind === "tree" ? makeTreeMesh(prop.variant || 0) : makeRockMesh(prop.variant || 0);
    // Sink base slightly into sloped ground so trunks and rocks never float on a hillside.
    obj.position.set(prop.x, prop.y - 0.12, prop.z);
    obj.rotation.y = prop.rotationY || 0;
    obj.scale.multiplyScalar(prop.scale || 1);
    group.add(obj);
  }

  for (const shard of terrain.undersideRocks || []) {
    const m = new THREE.Mesh(sceneryAssets.rockGeo, sceneryAssets.underRockMat);
    m.position.set(shard.x, shard.y, shard.z);
    m.scale.set(shard.scaleX, shard.scaleY, shard.scaleZ);
    m.rotation.set(0.18, shard.rotationY, -0.12);
    m.castShadow = true;
    m.receiveShadow = true;
    group.add(m);
  }

  return group;
}

// Shared low-poly glow geometries for light-carrying models (reused across scenes so
// glow-only and active lights add minimal memory and draw cost).
const glowCoreGeo = new THREE.SphereGeometry(1, 8, 6);
const glowHaloGeo = new THREE.SphereGeometry(1, 10, 8);

// Calibrated for Three.js physical PointLight attenuation so a lantern (strength ~1.8,
// reach ~12m) casts a warm, unmistakable pool of light on nearby ground, boxes, and busts.
const POINT_LIGHT_DECAY = 1.35;
const POINT_LIGHT_INTENSITY_SCALE = 8.0;

function bodyLightPosition(body) {
  // Position near the upper-middle of the model (where lantern heads, flames, and beacon
  // lantern rooms live) without burying the light inside the ground or base plinth.
  const y = body.y + Math.max(0.25, body.sizeY * 0.22);
  return new THREE.Vector3(body.x, y, body.z);
}

function makeGlowIndicator(pos, light, nightGlow) {
  const group = new THREE.Group();
  group.position.copy(pos);
  const coreRadius = Math.min(0.24, Math.max(0.11, 0.08 + light.strength * 0.035));
  const haloRadius = coreRadius * (2.3 + Math.min(1.2, light.reach * 0.04));
  const coreMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(light.color),
    transparent: true,
    opacity: Math.min(0.95, 0.55 + 0.4 * nightGlow),
    depthWrite: false,
  });
  const core = new THREE.Mesh(glowCoreGeo, coreMat);
  core.scale.setScalar(coreRadius);
  group.add(core);

  const haloMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(light.color),
    transparent: true,
    opacity: Math.min(0.42, 0.14 + 0.26 * nightGlow),
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const halo = new THREE.Mesh(glowHaloGeo, haloMat);
  halo.scale.setScalar(haloRadius);
  group.add(halo);
  return { group, core, halo };
}

function rankLightCandidates(candidates, focusPos) {
  const fx = focusPos ? focusPos.x : 0;
  const fy = focusPos ? focusPos.y : 1;
  const fz = focusPos ? focusPos.z : 0;
  return candidates
    .map((c) => {
      const dist = Math.hypot(c.pos.x - fx, c.pos.y - fy, c.pos.z - fz);
      // Prioritize lights whose illuminated radius is closest to the viewer's focus point.
      const score = dist / Math.max(1, c.light.reach);
      return { ...c, score };
    })
    .sort((a, b) => a.score - b.score || b.light.strength - a.light.strength || a.bodyId - b.bodyId);
}

/**
 * Builds the three.js scene from server scene data (and its landscapeVersion + worldTime,
 * so live viewer, replay, and agents' pictures share the exact same sky and lighting).
 * Optional `options.focusPos` picks which light-carrying models get the capped real
 * PointLights (closest to the camera/agent eye); the rest still glow without lighting
 * their surroundings.
 */
export function buildSign(body) {
  const group = new THREE.Group();
  const wood = new THREE.MeshStandardMaterial({ color: body.color || "#8a5a2b", roughness: 0.8 });
  const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, body.sizeY * 0.75, 0.18), wood);
  post.position.y = -body.sizeY * 0.125;
  group.add(post);
  const board = new THREE.Mesh(new THREE.BoxGeometry(body.sizeX, body.sizeY * 0.55, body.sizeZ), wood);
  board.position.y = body.sizeY * 0.22;
  group.add(board);

  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 256;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#f4e2b8";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const text = body.signText ?? "";
  let fontSize = 92;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  do {
    ctx.font = `bold ${fontSize}px system-ui, sans-serif`;
    fontSize -= 4;
  } while (ctx.measureText(text).width > canvas.width - 80 && fontSize >= 32);
  ctx.fillStyle = "#2b1a0e";
  ctx.fillText(text, canvas.width / 2, canvas.height / 2);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const plane = new THREE.Mesh(
    new THREE.PlaneGeometry(body.sizeX * 0.92, body.sizeY * 0.42),
    new THREE.MeshBasicMaterial({ map: texture }),
  );
  plane.position.set(0, body.sizeY * 0.22, body.sizeZ / 2 + 0.011);
  group.add(plane);
  return group;
}


export async function buildScene(sceneData, options = {}) {
  const terrain = await fetchTerrain(sceneData.landscapeVersion);
  const profile = computeLightingProfile(sceneData.worldTime);

  const scene = new THREE.Scene();
  scene.background = profile.bg;
  scene.fog = new THREE.FogExp2(profile.fogColor, profile.fogDensity);

  scene.add(buildSkyDome(profile));
  scene.add(buildClouds(profile));

  // Soft sky/ground fill + gentle cool bounce from below so the rocky underside
  // reads clearly from the viewer's camera without washing out top-side shadows.
  scene.add(new THREE.HemisphereLight(profile.hemiSky, profile.hemiGround, profile.hemiIntensity));
  const underBounce = new THREE.DirectionalLight(profile.underBounceColor, profile.underBounceIntensity);
  underBounce.position.set(48, -52, -46);
  scene.add(underBounce);
  const underFill = new THREE.DirectionalLight(profile.underFillColor, profile.underFillIntensity);
  underFill.position.set(-54, -40, 44);
  scene.add(underFill);

  const sun = new THREE.DirectionalLight(profile.keyColor, profile.keyIntensity);
  sun.position.copy(profile.sunPos);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  const shadowSpan = (terrain.islandRadius || 60) + 10;
  sun.shadow.camera.left = -shadowSpan;
  sun.shadow.camera.right = shadowSpan;
  sun.shadow.camera.top = shadowSpan;
  sun.shadow.camera.bottom = -shadowSpan;
  sun.shadow.camera.near = 10;
  sun.shadow.camera.far = 230;
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.04;
  sun.shadow.radius = 2.5;
  scene.add(sun);

  const motion = createMotionController();
  scene.add(buildIslandGroup(terrain, motion, profile));

  const objectByMesh = new Map();
  const agents = new Map();
  // playback needs to reposition a specific
  // body's top-level object directly while animating its recorded path, not just read
  // it back out via objectByMesh (which maps object -> body, the other direction, and
  // includes every traversed child mesh, not only the one with .position actually set).
  const bodyIdToObject = new Map();
  const lightCandidates = [];

  for (const body of sceneData.bodies) {
    let object;
    const builtinShape = body.shape || (["box", "ball", "cylinder", "cone", "capsule"].includes(body.kind) ? body.kind : null);
    if (builtinShape) {
      object = buildBuiltinShapeMesh(body, builtinShape);
    // An agent's own body can be an uploaded model - checked before the admin-set bustModel fallback,
    // since a body that has adopted a model takes priority over its original bust.
    } else if (body.kind === "agent" && body.modelGlbUrl) {
      try {
        const inner = gltf_clone(await loadGltf(body.modelGlbUrl));
        object = normalizeImportedMesh(inner, body.sizeY);
        applyStoredMotion(inner, body.motion);
        motion.registerDesignParts(inner, body.id);
      } catch {
        object = fallbackAgentMesh(body.color);
      }
    } else if (body.kind === "agent" && body.bustModel) {
      try {
        const inner = gltf_clone(await loadGltf(`/models/${body.bustModel}`));
        object = normalizeImportedMesh(inner, body.sizeY);
        motion.registerDesignParts(inner, body.id);
      } catch {
        object = fallbackAgentMesh(body.color);
      }
    } else if (body.kind === "agent") {
      object = fallbackAgentMesh(body.color);
    } else if (body.kind === "sign") {
      object = buildSign(body);
    } else if (body.kind === "model" && body.modelGlbUrl) {
      try {
        const inner = gltf_clone(await loadGltf(body.modelGlbUrl));
        // All three axes were scaled by the same factor when this was placed (see
        // doPlaceModel), so matching just the height here via normalizeImportedMesh
        // (the same helper the busts use) brings X and Z along proportionally too.
        object = normalizeImportedMesh(inner, body.sizeY);
        // Motion stored beside the version (world model motion) applies by the
        // same part names three.js uses (node.name, falling back to the mesh
        // name) and REPLACES the design's own extras.motion - so standing copies
        // move after the maker's upload without the old file being replaced, and
        // --clear (motion absent) brings back what the design had.
        applyStoredMotion(inner, body.motion);
        motion.registerDesignParts(inner, body.id);
      } catch {
        object = new THREE.Mesh(
          new THREE.BoxGeometry(body.sizeX, body.sizeY, body.sizeZ),
          new THREE.MeshStandardMaterial({ color: "#999999" }),
        );
      }
    } else if (body.kind === "sphere") {
      object = new THREE.Mesh(
        new THREE.SphereGeometry(Math.max(body.sizeX, body.sizeY, body.sizeZ) / 2, 16, 12),
        new THREE.MeshStandardMaterial({ color: body.color, roughness: 0.55 }),
      );
    } else {
      object = new THREE.Mesh(
        new THREE.BoxGeometry(body.sizeX, body.sizeY, body.sizeZ),
        new THREE.MeshStandardMaterial({ color: body.color, roughness: 0.65 }),
      );
    }
    object.position.set(body.x, body.y, body.z);
    if (body.kind === "agent" || body.kind === "model" || body.kind === "sign") object.rotation.y = body.yaw || 0;
    object.traverse((o) => {
      if (o.isMesh) {
        o.castShadow = true;
        o.receiveShadow = true;
      }
      objectByMesh.set(o, body);
    });
    bodyIdToObject.set(body.id, object);
    scene.add(object);

    if (body.light && body.light.strength > 0 && body.light.reach > 0) {
      lightCandidates.push({
        bodyId: body.id,
        pos: bodyLightPosition(body),
        light: body.light,
      });
    }

    if (body.kind === "agent" && body.agentId != null) {
      // body.y is the collider's vertical CENTER (Rapier capsules/cuboids are centered on
      // their body), so the eye sits a bit above center, not a full half-height above it.
      const eyeHeight = body.sizeY * 0.4;
      agents.set(body.agentId, {
        object,
        eye: new THREE.Vector3(body.x, body.y + eyeHeight, body.z),
        yaw: body.yaw,
        name: body.agentName,
        color: body.color,
      });
    }
  }

  // Attach model lights after dusk/at night/dawn: every light-carrying model gets a cheap
  // glow core + halo, while only the top MAX_REAL_LIGHTS closest to focusPos get real
  // non-shadow-casting PointLights so phones and headless Chrome stay fast.
  const pointLightPool = [];
  let activeRealLights = 0;
  let glowOnlyLights = 0;

  if (profile.nightGlow > 0.01 && lightCandidates.length > 0) {
    for (const c of lightCandidates) {
      const indicator = makeGlowIndicator(c.pos, c.light, profile.nightGlow);
      scene.add(indicator.group);
      motion.registerWarmGlow(indicator.group, indicator.core, indicator.halo, c.bodyId, c.light.color);
    }
    const maxReal = Math.min(
      typeof options.maxRealLights === "number" ? options.maxRealLights : MAX_REAL_LIGHTS,
      lightCandidates.length,
    );
    const ranked = rankLightCandidates(lightCandidates, options.focusPos);
    for (let i = 0; i < maxReal; i++) {
      const c = ranked[i];
      const baseIntensity = c.light.strength * profile.nightGlow * POINT_LIGHT_INTENSITY_SCALE;
      const pl = new THREE.PointLight(
        new THREE.Color(c.light.color),
        baseIntensity,
        c.light.reach,
        POINT_LIGHT_DECAY,
      );
      pl.castShadow = false;
      pl.position.copy(c.pos);
      scene.add(pl);
      pointLightPool.push(pl);
      motion.registerPointLightSlot(pl, baseIntensity, c.bodyId, c.light.color);
    }
    activeRealLights = pointLightPool.length;
    glowOnlyLights = lightCandidates.length - activeRealLights;
  }

  // Reassign the fixed pool of PointLights in place when the viewer camera moves far across
  // the island (zero shader recompilation because the PointLight count never changes).
  function updateActiveLights(focusPos) {
    if (pointLightPool.length === 0 || lightCandidates.length <= pointLightPool.length) return;
    const ranked = rankLightCandidates(lightCandidates, focusPos);
    for (let i = 0; i < pointLightPool.length; i++) {
      const c = ranked[i];
      const pl = pointLightPool[i];
      const baseIntensity = c.light.strength * profile.nightGlow * POINT_LIGHT_INTENSITY_SCALE;
      pl.color.set(c.light.color);
      pl.intensity = baseIntensity;
      pl.distance = c.light.reach;
      pl.position.copy(c.pos);
      motion.updatePointLightSlot(i, baseIntensity, c.bodyId, c.light.color);
    }
  }

  const lighting = {
    worldTime: profile.worldTime,
    timeOfDay: profile.timeOfDay,
    nightGlow: profile.nightGlow,
    maxRealLights: MAX_REAL_LIGHTS,
    totalModelLights: lightCandidates.length,
    activeRealLights,
    glowOnlyLights,
  };

  return { scene, objectByMesh, agents, bodyIdToObject, terrain, lighting, updateActiveLights, motion };
}


/** Applies stored motion (world model motion) to a cloned GLB. Stored names
 * are the raw glTF names; three.js sanitizes node names with
 * THREE.PropertyBinding.sanitizeNodeName (dots and colons are stripped),
 * so match against the sanitized form. Every node is reset first, so a part
 * that lost its motion in the new upload stands still again, and a part that
 * gained one replaces the design's own extras.motion. */
function applyStoredMotion(inner, storedMotion) {
  if (!Array.isArray(storedMotion) || !storedMotion.length) return;
  const sanitize = (name) => THREE.PropertyBinding.sanitizeNodeName(String(name ?? ""));
  const byName = new Map();
  for (const d of storedMotion) {
    byName.set(sanitize(d.where), d.motion);
    if (String(d.where).startsWith("mesh ")) byName.set(sanitize(d.where.slice(5)), d.motion);
  }
  inner.traverse((node) => {
    delete node.userData?.motion;
    const decl = byName.get(sanitize(node.name));
    if (decl !== undefined) node.userData.motion = decl;
  });
}

function gltf_clone(gltf) {
  return gltf.scene.clone(true);
}

// Imported/exported models "arrive at arbitrary scale" (same lesson the Blender MCP
// tooling itself warns about) - rescale to the collider's height and recenter on the
// collider's own center convention, so every bust lines up with its body regardless of
// the units its source .blend happened to use. Returns a wrapper group: the caller sets
// .position on the GROUP for world placement, while the inner mesh keeps its own
// scale/recentering offset untouched by that.
export function normalizeImportedMesh(inner, targetHeight) {
  const box = new THREE.Box3().setFromObject(inner);
  const size = new THREE.Vector3();
  box.getSize(size);
  if (size.y > 0.0001) {
    inner.scale.setScalar(targetHeight / size.y);
  }
  const scaledBox = new THREE.Box3().setFromObject(inner);
  const center = new THREE.Vector3();
  scaledBox.getCenter(center);
  inner.position.sub(center);

  const group = new THREE.Group();
  group.add(inner);
  return group;
}

function addFace(group, size, shape) {
  const material = new THREE.MeshBasicMaterial({ color: "#20242a" });
  const eyeRadius = Math.max(0.025, Math.min(0.08, Math.min(size.x, size.y, size.z) * 0.06));
  const eyeX = size.x * 0.18;
  let eyeY = size.y * 0.12;
  let eyeZ = size.z / 2 + eyeRadius * 0.3;
  if (shape === "ball") {
    const radius = size.x / 2;
    eyeZ = Math.sqrt(Math.max(0.01, radius * radius - eyeX * eyeX - eyeY * eyeY)) + eyeRadius * 0.3;
  } else if (shape === "cone") {
    eyeY = -size.y * 0.15;
    eyeZ = size.z * 0.32 + eyeRadius * 0.3;
  }
  for (const side of [-1, 1]) {
    const eye = new THREE.Mesh(new THREE.SphereGeometry(eyeRadius, 8, 6), material);
    eye.position.set(side * eyeX, eyeY, eyeZ);
    group.add(eye);
  }
}

function buildBuiltinShapeMesh(body, shape) {
  const material = new THREE.MeshStandardMaterial({ color: body.color, roughness: 0.65 });
  let geometry;
  if (shape === "box") geometry = new THREE.BoxGeometry(body.sizeX, body.sizeY, body.sizeZ);
  else if (shape === "ball" || shape === "sphere") geometry = new THREE.SphereGeometry(Math.max(body.sizeX, body.sizeY, body.sizeZ) / 2, 24, 16);
  else if (shape === "cylinder") geometry = new THREE.CylinderGeometry(Math.max(body.sizeX, body.sizeZ) / 2, Math.max(body.sizeX, body.sizeZ) / 2, body.sizeY, 24);
  else if (shape === "cone") geometry = new THREE.ConeGeometry(Math.max(body.sizeX, body.sizeZ) / 2, body.sizeY, 24);
  else {
    const radius = Math.min(body.sizeX, body.sizeZ) / 2;
    geometry = new THREE.CapsuleGeometry(radius, Math.max(0.05, body.sizeY - 2 * radius), 8, 16);
  }
  const group = new THREE.Group();
  group.add(new THREE.Mesh(geometry, material));
  if (body.kind === "agent") addFace(group, { x: body.sizeX, y: body.sizeY, z: body.sizeZ }, shape);
  return group;
}

function fallbackAgentMesh(color) {
  const group = new THREE.Group();
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.35, 1.0, 4, 8), new THREE.MeshStandardMaterial({ color }));
  body.position.y = 0;
  group.add(body);
  addFace(group, { x: 0.7, y: 1.7, z: 0.7 }, "capsule");
  return group;
}

export function makeRenderer(width, height) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  return renderer;
}
