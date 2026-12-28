import * as THREE from "three";
import { buildScene, makeRenderer, fetchScene } from "/scene.js";
import { agentColor, registerAgentColors, loadAgentMeta } from "/agent-colors.js";
import { initChatPanel } from "/chat-panel.js";

const width = () => window.innerWidth;
const height = () => window.innerHeight;

const renderer = makeRenderer(width(), height());
document.body.insertBefore(renderer.domElement, document.body.firstChild);

const camera = new THREE.PerspectiveCamera(70, width() / height(), 0.1, 800);
camera.position.set(66, 42, 72);
camera.lookAt(0, 0, 0);

let scene, objectByMesh, agents, bodyIdToObject;
let sceneLighting = null;
let updateActiveLights = null;
let sceneMotion = null;
const lastLightFocusPos = new THREE.Vector3();

// Viewer-only gentle motion:
// starts off when the device asks for reduced motion, stops while the page is hidden,
// and snaps every animated part/light/water back to its rest pose when turned off.
const reducedMotionMq = typeof window.matchMedia === "function"
  ? window.matchMedia("(prefers-reduced-motion: reduce)")
  : null;
let motionEnabled = !(reducedMotionMq && reducedMotionMq.matches);
let motionUserOverride = false;
let motionElapsed = 0;
let rafId = null;
let pausedForVisibility = document.hidden;

const motionToggleBtn = document.getElementById("motion-toggle");
function syncMotionToggle() {
  if (!motionToggleBtn) return;
  motionToggleBtn.textContent = motionEnabled ? "Motion: On" : "Motion: Off";
  motionToggleBtn.setAttribute("aria-pressed", motionEnabled ? "true" : "false");
  motionToggleBtn.classList.toggle("motion-active", motionEnabled);
}
function setMotionEnabled(next) {
  motionEnabled = Boolean(next);
  syncMotionToggle();
  if (!sceneMotion) return;
  if (motionEnabled) {
    sceneMotion.update(motionElapsed);
  } else {
    sceneMotion.reset();
    if (scene && !document.hidden) renderer.render(scene, camera);
  }
}
syncMotionToggle();
if (motionToggleBtn) {
  motionToggleBtn.addEventListener("click", () => {
    motionUserOverride = true;
    setMotionEnabled(!motionEnabled);
  });
}
if (reducedMotionMq && typeof reducedMotionMq.addEventListener === "function") {
  reducedMotionMq.addEventListener("change", (e) => {
    if (!motionUserOverride) setMotionEnabled(!e.matches);
  });
}
// false while 's playback is driving the scene - the
// live-updating WS handler below is a no-op during that time, so scrubbing through the
// past isn't fought by the live world reasserting itself every time something moves.
let liveMode = true;
let wsReady = false;
// "watch through their eyes." Declared here
// (not down by setEyeFollow/clearEyeFollow) so setSceneFromBodies can read it - every
// playback jump rebuilds the scene from scratch, so the "don't render your own bust
// from inside it" exclusion below has to be re-applied each time, not just once.
let eyeFollowAgentId = null;

/** Rebuilds the three.js scene from a bare bodies array - the one thing both the live
 * world (/api/scene) and playback (/api/replay/state) ultimately produce, in the exact
 * same shape (see src/scene-view.ts), so this function neither knows nor cares which. */
export async function setSceneFromBodies(bodies, landscapeVersion, worldTime) {
  const built = await buildScene({ bodies, landscapeVersion, worldTime }, { focusPos: camera.position });
  scene = built.scene;
  objectByMesh = built.objectByMesh;
  agents = built.agents;
  bodyIdToObject = built.bodyIdToObject;
  sceneLighting = built.lighting;
  updateActiveLights = built.updateActiveLights;
  sceneMotion = built.motion ?? null;
  if (sceneMotion && motionEnabled && !pausedForVisibility) {
    sceneMotion.update(motionElapsed);
  }
  lastLightFocusPos.copy(camera.position);
  registerAgentColors([...agents.values()]);
  if (eyeFollowAgentId != null && agents.has(eyeFollowAgentId)) {
    // Same reason render.html's own eye-view removes it: the camera sits inside this
    // mesh's own bounding box, so without this you see the inside of your own head.
    scene.remove(agents.get(eyeFollowAgentId).object);
  }
  const agentsTitle = document.querySelector("#agents strong");
  if (agentsTitle && sceneLighting?.timeOfDay) {
    agentsTitle.textContent = `Agents · ${sceneLighting.timeOfDay}`;
  }
  renderAgentList();
  return built;
}

/** For replay.js's path animation - the one three.js object whose .position it should
 * tween frame-by-frame while a recorded path plays. */
export function getObjectForBody(bodyId) {
  return bodyIdToObject?.get(bodyId) ?? null;
}

async function reloadLive() {
  const data = await fetchScene();
  await setSceneFromBodies(data.bodies, data.landscapeVersion, data.worldTime);
}
await reloadLive();

window.addEventListener("resize", () => {
  renderer.setSize(width(), height());
  camera.aspect = width() / height();
  camera.updateProjectionMatrix();
});

// ---- Free-fly camera: no collision, no body. ----
const keys = new Set();
window.addEventListener("keydown", (e) => keys.add(e.code));
window.addEventListener("keyup", (e) => keys.delete(e.code));
let speed = 16;
window.addEventListener("wheel", (e) => {
  speed = Math.max(1, Math.min(90, speed - e.deltaY * 0.03));
});

let yaw = Math.PI + Math.atan2(camera.position.x, camera.position.z);
let pitch = -0.4;
let dragging = false;
renderer.domElement.addEventListener("mousedown", () => (dragging = true));
window.addEventListener("mouseup", () => (dragging = false));
window.addEventListener("mousemove", (e) => {
  if (!dragging) return;
  yaw -= e.movementX * 0.003;
  pitch = Math.max(-1.4, Math.min(1.4, pitch - e.movementY * 0.003));
});

// ---- Phone map controls. One finger pans so the ground
// stays under the finger (measured with groundPointUnder, with a horizon limit); pinch zooms
// toward the midpoint, two fingers up/down tilt, two fingers twist rotate around the midpoint.
// Gesture type is decided from the TOTAL movement since the gesture started, never from
// per-event deltas, so slow 60-120 Hz phones work. Once decided, every later change is applied
// smoothly from the decision point - however small - with no jump. Pinch and twist combine;
// tilt, once chosen, stays until a finger lifts. Mouse and keyboard above are untouched.
// ?touch=1 forces the touch UI on for testing. ----
const touchUI = new URLSearchParams(location.search).get("touch") === "1" ||
  matchMedia("(pointer: coarse)").matches || "ontouchstart" in window;
if (touchUI) document.body.classList.add("touch-ui");

const canvasEl = renderer.domElement;
const MIN_PITCH = -1.35, MAX_PITCH = -0.15; // always looking somewhat down: no flip, no underground
const MIN_DIST = 12, MAX_DIST = 220, ISLAND_R = 150;
const DIST_T = 6, ANG_T = 0.05, MID_T = 6; // small TOTAL-movement thresholds
let gesture = null; // two-finger state
let panAnchor = null; // ground point under the first finger at drag start

function touchDist2(a, b) { return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); }
function midOf(a, b) { return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 }; }
function angleOf(a, b) { return Math.atan2(b.clientY - a.clientY, b.clientX - a.clientX); }
function normAngle(a) {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

function groundPointUnder(clientX, clientY) {
  // camera.matrixWorld is only refreshed at render time. With several touch events per frame
  // it is stale, so every lookup used the old camera and the pan steps accumulated into a
  // drift. Sync position and orientation to the current yaw/pitch before every lookup.
  const forward = new THREE.Vector3(
    Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
  camera.lookAt(camera.position.clone().add(forward));
  camera.updateMatrixWorld();
  const ndc = new THREE.Vector2((clientX / width()) * 2 - 1, -(clientY / height()) * 2 + 1);
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, camera);
  const hit = new THREE.Vector3();
  const pointed = ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), hit);
  // Near the horizon the intersection can be thousands of metres away. Treat anything beyond
  // ~300m as no hit, both when a drag starts and while it moves, so a small drag there cannot
  // leap to the edge of the island.
  if (!pointed || hit.distanceTo(camera.position) > 300) return null;
  return hit;
}

function clampCamera() {
  camera.position.y = Math.max(2, camera.position.y); // never under the ground
  const r = Math.hypot(camera.position.x, camera.position.z);
  if (r > ISLAND_R) { // never get lost far from the island
    const s = ISLAND_R / r;
    camera.position.x *= s;
    camera.position.z *= s;
  }
}

function rebase(g, a, b) {
  // Re-anchor at the current finger state: nothing is applied at the decision point itself,
  // so there is no jump; every later change is applied smoothly from here.
  g.startDist = touchDist2(a, b);
  g.startAngle = angleOf(a, b);
  g.startMid = midOf(a, b);
  g.startA = { x: a.clientX, y: a.clientY };
  g.startB = { x: b.clientX, y: b.clientY };
  g.startOffset = camera.position.clone().sub(g.center);
  g.startYaw = yaw;
  g.startPitch = pitch;
}

canvasEl.addEventListener("touchstart", (e) => {
  e.preventDefault();
  if (e.touches.length === 1) {
    const t = e.touches[0];
    panAnchor = groundPointUnder(t.clientX, t.clientY); // null near the horizon: no panning
    gesture = null;
  } else if (e.touches.length >= 2) {
    const [a, b] = e.touches;
    const mid = midOf(a, b);
    gesture = {
      center: groundPointUnder(mid.x, mid.y) || camera.position.clone().add(new THREE.Vector3(0, -20, 0)),
      startDist: touchDist2(a, b),
      startAngle: angleOf(a, b),
      startMid: mid,
      startA: { x: a.clientX, y: a.clientY },
      startB: { x: b.clientX, y: b.clientY },
      startOffset: new THREE.Vector3(),
      startYaw: yaw,
      startPitch: pitch,
      mode: null,
    };
    rebase(gesture, a, b);
    panAnchor = null;
  }
}, { passive: false });

canvasEl.addEventListener("touchmove", (e) => {
  e.preventDefault();
  if (e.touches.length === 1) {
    const t = e.touches[0];
    if (!panAnchor && !gesture) panAnchor = groundPointUnder(t.clientX, t.clientY);
    if (gesture) {
      // Two fingers lifted to one: re-anchor without touching the view, so no jump.
      gesture = null;
      panAnchor = groundPointUnder(t.clientX, t.clientY);
    } else if (panAnchor) {
      const g1 = groundPointUnder(t.clientX, t.clientY);
      // Move by the difference between the old and new ground points, so the ground stays
      // under the finger. Near the horizon groundPointUnder returns null: no panning there.
      if (g1) {
        // Translating the camera by d moves the ground under a fixed finger by +d, so to keep
        // the anchor under the finger the camera must move by (anchor - g1), not the reverse.
        camera.position.add(panAnchor.clone().sub(g1));
        clampCamera();
      }
    }
    return;
  }
  if (e.touches.length < 2 || !gesture) return;
  const g = gesture;
  const [a, b] = e.touches;
  const dist = touchDist2(a, b);
  const angle = angleOf(a, b);
  const mid = midOf(a, b);
  const totalDist = dist - g.startDist;
  const dAngle = normAngle(angle - g.startAngle);
  const totalMidY = mid.y - g.startMid.y;
  const dyA = a.clientY - g.startA.y;
  const dyB = b.clientY - g.startB.y;
  const sameVertical = (dyA > 0 && dyB > 0) || (dyA < 0 && dyB < 0);

  if (!g.mode) {
    // Decide from the TOTAL movement since the gesture started, with small thresholds.
    const passedDist = Math.abs(totalDist) > DIST_T;
    const passedAngle = Math.abs(dAngle) > ANG_T;
    if (sameVertical && Math.abs(totalMidY) > MID_T && Math.abs(totalDist) < DIST_T * 2 && Math.abs(dAngle) < ANG_T * 2) {
      g.mode = "tilt";
    } else if (passedDist && passedAngle) {
      // Both passed before a mode was chosen: pinchTwist. Picking pinch or twist here would
      // freeze, because each of those needs the other to still be small.
      g.mode = "pinchTwist";
    } else if (passedDist) {
      g.mode = "pinch";
    } else if (passedAngle) {
      g.mode = "twist";
    }
    if (g.mode) rebase(g, a, b); // no jump at the decision point
    return;
  }
  if (g.mode === "tilt") {
    // Tilt is sticky until a finger lifts.
    // Fingers up tilts towards the horizon, fingers down tilts further down.
    const newPitch = THREE.MathUtils.clamp(g.startPitch - (mid.y - g.startMid.y) * 0.004, MIN_PITCH, MAX_PITCH);
    const actual = newPitch - g.startPitch;
    const off = g.startOffset.clone();
    const right = new THREE.Vector3(Math.cos(g.startYaw), 0, -Math.sin(g.startYaw)).normalize();
    // This right vector points left in view space, so rotate by -actual to keep the
    // view-centre ground point fixed while tilting.
    off.applyAxisAngle(right, -actual);
    camera.position.copy(g.center).add(off);
    pitch = newPitch;
    yaw = g.startYaw;
    clampCamera();
    return;
  }
  // Once a mode is chosen, upgrade when the other component passes its threshold. The
  // midpoint does not have to stay still: real hands exceed 6px, and blocking the upgrade on
  // that would freeze a pinch+twist gesture halfway through.
  if (g.mode === "pinch" && Math.abs(dAngle) > ANG_T) {
    g.mode = "pinchTwist";
    rebase(g, a, b);
    return;
  }
  if (g.mode === "twist" && Math.abs(totalDist) > DIST_T) {
    g.mode = "pinchTwist";
    rebase(g, a, b);
    return;
  }
  // Apply every later change smoothly, however small, as an absolute function of the fingers.
  const off = g.startOffset.clone();
  if (g.mode === "pinch" || g.mode === "pinchTwist") {
    off.setLength(THREE.MathUtils.clamp(off.length() * (g.startDist / dist), MIN_DIST, MAX_DIST));
  }
  if (g.mode === "twist" || g.mode === "pinchTwist") {
    off.applyAxisAngle(new THREE.Vector3(0, 1, 0), dAngle);
    yaw = g.startYaw + dAngle;
  } else {
    yaw = g.startYaw;
  }
  pitch = g.startPitch;
  camera.position.copy(g.center).add(off);
  clampCamera();
}, { passive: false });

function endTouches(e) {
  if (e.touches.length === 1) {
    const t = e.touches[0];
    gesture = null;
    panAnchor = groundPointUnder(t.clientX, t.clientY); // re-anchor, no view change
  } else if (e.touches.length === 0) {
    gesture = null;
    panAnchor = null;
  }
}
canvasEl.addEventListener("touchend", endTouches);
canvasEl.addEventListener("touchcancel", endTouches);

// Small button that brings the whole island back into view.
const resetBtn = document.getElementById("touch-reset");
if (resetBtn) {
  resetBtn.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    camera.position.set(66, 42, 72);
    yaw = Math.PI + Math.atan2(66, 72);
    pitch = -0.4;
    camera.lookAt(0, 0, 0);
    gesture = null;
    panAnchor = null;
  });
}

// Read-only hook so the touch tests can assert camera state without pixel diffing.
window.__worldViewer = {
  getState: () => ({
    yaw,
    pitch,
    speed,
    pos: camera.position.toArray(),
    keys: [...keys],
    lighting: sceneLighting,
    wsReady,
    motion: {
      enabled: motionEnabled,
      running: rafId != null && !pausedForVisibility,
      pausedForVisibility,
      reducedMotion: Boolean(reducedMotionMq && reducedMotionMq.matches),
      elapsed: motionElapsed,
      ...(sceneMotion ? sceneMotion.stats() : { animatedParts: 0, pondTargets: 0, warmGlows: 0, warmPointLights: 0 }),
    },
  }),
  getBodyPartTransforms: (bodyId) => {
    const root = bodyIdToObject?.get(bodyId);
    if (!root) return null;
    const parts = {};
    root.traverse((o) => {
      if (o === root || !o.name) return;
      parts[o.name] = {
        pos: o.position.toArray(),
        quat: o.quaternion.toArray(),
        scale: o.scale.toArray(),
      };
    });
    return parts;
  },
  groundAt: (x, y) => {
    const p = groundPointUnder(x, y);
    return p ? p.toArray() : null;
  },
  setPose: (yawValue, pitchValue, pos) => {
    yaw = yawValue;
    pitch = pitchValue;
    camera.position.set(pos[0], pos[1], pos[2]);
    const forward = new THREE.Vector3(
      Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
    camera.lookAt(camera.position.clone().add(forward));
    camera.updateMatrixWorld();
  },
};

// "The camera stays free during playback. Follow
// an agent, or watch through their eyes." Free-fly (above) is the default; this is the
// one alternative mode, toggled by replay.js, not by anything in the live viewer.
// (eyeFollowAgentId itself is declared up top, next to setSceneFromBodies - see there.)
export function setEyeFollow(agentId) {
  eyeFollowAgentId = agentId;
  // The scene already exists from before this was turned on - apply the same
  // own-bust exclusion immediately rather than waiting for the next rebuild.
  if (agents?.has(agentId)) scene?.remove(agents.get(agentId).object);
}
export function clearEyeFollow() {
  // Put the excluded bust back before forgetting which agent it was - otherwise it stays
  // missing from the current scene instance until the next full rebuild happens to run.
  if (eyeFollowAgentId != null && agents?.has(eyeFollowAgentId)) scene?.add(agents.get(eyeFollowAgentId).object);
  eyeFollowAgentId = null;
}
export function isEyeFollowing() {
  return eyeFollowAgentId;
}

const clock = new THREE.Clock();
function animate() {
  if (document.hidden) {
    rafId = null;
    pausedForVisibility = true;
    return;
  }
  rafId = requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.1);

  if (eyeFollowAgentId != null && agents?.has(eyeFollowAgentId)) {
    const a = agents.get(eyeFollowAgentId);
    camera.position.copy(a.eye);
    camera.rotation.set(0, 0, 0);
    camera.lookAt(a.eye.clone().add(new THREE.Vector3(Math.sin(a.yaw), 0, Math.cos(a.yaw))));
  } else {
    const forward = new THREE.Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
    const right = new THREE.Vector3(Math.sin(yaw + Math.PI / 2), 0, Math.cos(yaw + Math.PI / 2));
    const move = new THREE.Vector3();
    if (keys.has("KeyW")) move.add(forward);
    if (keys.has("KeyS")) move.sub(forward);
    if (keys.has("KeyA")) move.sub(right);
    if (keys.has("KeyD")) move.add(right);
    if (keys.has("Space")) move.y += 1;
    if (keys.has("ShiftLeft")) move.y -= 1;
    if (move.lengthSq() > 0) camera.position.addScaledVector(move.normalize(), speed * dt);
    camera.rotation.set(0, 0, 0);
    camera.lookAt(camera.position.clone().add(forward));
  }

  if (updateActiveLights && sceneLighting?.glowOnlyLights > 0 && camera.position.distanceToSquared(lastLightFocusPos) > 64) {
    updateActiveLights(camera.position);
    lastLightFocusPos.copy(camera.position);
  }

  if (motionEnabled && sceneMotion) {
    motionElapsed += dt;
    sceneMotion.update(motionElapsed);
  }

  if (scene) renderer.render(scene, camera);
}

function startLoop() {
  if (rafId != null || document.hidden) return;
  pausedForVisibility = false;
  clock.getDelta();
  rafId = requestAnimationFrame(animate);
}

function stopLoop() {
  pausedForVisibility = true;
  if (rafId != null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopLoop();
  else startLoop();
});

if (!document.hidden) startLoop();

// ---- Click to inspect: who made it, who last moved it. Playback (replay.js) swaps
// this out for its own handler (object history + jump-to-step) via setInspectHandler;
// this is the live-world default. ----
function defaultInspect(body, panel) {
  const strong = document.createElement("strong");
  if (body.kind === "agent") {
    strong.textContent = `${body.agentName}'s bust`;
    panel.appendChild(strong);
    if (body.modelName) {
      panel.appendChild(document.createElement("br"));
      panel.appendChild(document.createTextNode(`a ${body.modelName} model, made by ${body.modelMakerName}`));
    }
  } else if (body.kind === "sign") {
    strong.textContent = body.signText ? `a wooden sign saying ${JSON.stringify(body.signText)}` : "a wooden sign with no text";
    panel.appendChild(strong);
    panel.appendChild(document.createElement("br"));
    panel.appendChild(document.createTextNode(`made by ${body.ownerName ?? "the world"}`));
  } else if (body.kind === "model") {
    strong.textContent = `a model named ${body.modelName ?? "unknown"}`;
    panel.appendChild(strong);
    panel.appendChild(document.createElement("br"));
    panel.appendChild(document.createTextNode(`made by ${body.modelMakerName ?? "someone"}, placed by ${body.ownerName ?? "someone"}`));
    if (body.light) {
      panel.appendChild(document.createElement("br"));
      panel.appendChild(
        document.createTextNode(`light: ${body.light.color} (strength ${body.light.strength}, reach ${body.light.reach}m)`),
      );
    }
  } else {
    strong.textContent = `${body.color} ${body.kind}`;
    panel.appendChild(strong);
    panel.appendChild(document.createElement("br"));
    panel.appendChild(document.createTextNode(`made by ${body.ownerName ?? "the world"}`));
  }
}
let inspectHandler = defaultInspect;
export function setInspectHandler(fn) {
  inspectHandler = fn || defaultInspect;
}

const raycaster = new THREE.Raycaster();
renderer.domElement.addEventListener("click", (e) => {
  if (!scene) return;
  const ndc = new THREE.Vector2((e.clientX / width()) * 2 - 1, -(e.clientY / height()) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const hits = raycaster.intersectObjects(scene.children, true);
  const panel = document.getElementById("inspect");
  for (const hit of hits) {
    const body = objectByMesh.get(hit.object);
    if (!body) continue;
    panel.style.display = "block";
    // Built with textContent, never innerHTML: body.color and names are agent-supplied
    // (via `place --color`) and must never run as HTML - same rule chat already follows.
    panel.replaceChildren();
    inspectHandler(body, panel);
    return;
  }
  panel.style.display = "none";
});

const chatPanel = initChatPanel();
document.getElementById("chat").addEventListener("click", () => chatPanel.open());

function flyToAgent(agentIdOrName) {
  if (!agents) return;
  let a = typeof agentIdOrName === "number" ? agents.get(agentIdOrName) : null;
  if (!a && typeof agentIdOrName === "string" && /^\d+$/.test(agentIdOrName)) a = agents.get(Number(agentIdOrName));
  if (!a && typeof agentIdOrName === "string") a = [...agents.values()].find((x) => x.name === agentIdOrName);
  if (!a) return;
  clearEyeFollow();
  const back = new THREE.Vector3(-Math.sin(a.yaw), 0.3, -Math.cos(a.yaw)).multiplyScalar(4);
  camera.position.copy(a.eye).add(back);
  camera.lookAt(a.eye);
  yaw = Math.atan2(a.eye.x - camera.position.x, a.eye.z - camera.position.z);
  pitch = 0;
}
window.addEventListener("fly-to-agent", (e) => flyToAgent(e.detail?.agentId ?? e.detail?.name));

function renderAgentList() {
  const ul = document.getElementById("agent-list");
  ul.replaceChildren();
  for (const [agentId, a] of agents) {
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = a.name;
    name.style.color = agentColor(a.name, a.color);
    li.appendChild(name);
    li.addEventListener("click", () => flyToAgent(agentId));
    ul.appendChild(li);
  }
}
export function getAgents() {
  return agents;
}

function chatNameButton(m) {
  const name = m.speaker_label ?? m.speaker ?? "unknown";
  const btn = document.createElement("button");
  btn.className = "chat-name";
  btn.style.color = agentColor(name, m.color);
  btn.textContent = name;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    flyToAgent(m.agent_id ?? name);
  });
  return btn;
}

let liveChatStep = null;

export function setChatMessages(messages, meta, live = false) {
  if (!live) liveChatStep = null;
  const ul = document.getElementById("messages");
  const atBottom = ul.scrollHeight - ul.scrollTop - ul.clientHeight < 24;
  const oldTop = ul.scrollTop;
  ul.replaceChildren();
  for (const m of messages) {
    const li = document.createElement("li");
    li.appendChild(chatNameButton(m));
    li.appendChild(document.createTextNode(`: ${m.message ?? ""}`));
    ul.appendChild(li);
  }
  if (atBottom) ul.scrollTop = ul.scrollHeight;
  else ul.scrollTop = oldTop;
  chatPanel.render(messages, meta);
}

async function loadChatLive() {
  if (!liveMode) return;
  try {
    const meta = await loadAgentMeta();
    if (!liveMode) return;
    if (liveChatStep === meta.lastStep) return;
    const res = await fetch(`/api/replay/state?step=${meta.lastStep}`);
    const state = await res.json();
    if (!liveMode) return;
    if (!state.ok) throw new Error(state.error || "chat state request failed");
    setChatMessages(state.chat, meta, true);
    liveChatStep = meta.lastStep;
  } catch {
    liveChatStep = null;
    if (!liveMode) return;
    const res = await fetch("/api/chat");
    const { messages } = await res.json();
    if (!liveMode) return;
    setChatMessages(messages, undefined, true);
  }
}
await loadChatLive();

/** replay.js calls this when the user hits Live or leaves the Replay tab - switches the
 * scene/chat back to the live world and resumes auto-updating on every "changed" push. */
export function setLiveMode(v) {
  liveMode = v;
  liveChatStep = null;
  if (v) {
    clearEyeFollow();
    setInspectHandler(null);
    reloadLive();
    loadChatLive();
  }
}

// ---- Live updates: the server pushes "changed" over WS whenever an action mutates
// the world, so the page updates by itself while agents play. Suppressed while playback
// (replay.js) owns the scene - playback never affects the live world, and agents can
// keep playing meanwhile, which cuts both ways: the live world continuing to play must
// not yank the view out from under someone scrubbing the past. ----
function connectWs() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  ws.addEventListener("open", () => {
    wsReady = true;
    if (liveMode) { reloadLive(); loadChatLive(); }
  });
  ws.addEventListener("close", () => { wsReady = false; setTimeout(connectWs, 2000); });
  ws.addEventListener("message", (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === "changed" && liveMode) {
      reloadLive();
      loadChatLive();
    }
  });
}
connectWs();
