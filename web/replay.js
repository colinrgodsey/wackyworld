// playback in the viewer. Kept in its own file - this only ever READS (it never affects
// the live world, and agents can keep playing meanwhile) and drives the shared
// camera/scene/renderer viewer.js already owns, through the small hook surface it
// exports (setSceneFromBodies, setChatMessages, setEyeFollow, setInspectHandler,
// setLiveMode, getObjectForBody) rather than keeping a second copy of any of that.
import {
  setSceneFromBodies,
  setChatMessages,
  setLiveMode,
  setEyeFollow,
  clearEyeFollow,
  isEyeFollowing,
  setInspectHandler,
  getObjectForBody,
} from "/viewer.js";
import { agentColor, registerAgentColors } from "/agent-colors.js";

const SPEEDS = [0.5, 1, 2, 4, 8, 16];
const MAX_STEP_PAUSE_MS = 1000; // "cuts the waiting [between actions] to at most a second"
const MAX_MARKS_WINDOW = 1000; // fetch marks for a window around the current step, not the whole history

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") el.className = v;
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v);
    }
  }
  for (const c of children) {
    if (c == null) continue;
    el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return el;
}

async function api(path) {
  const res = await fetch(path);
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "replay request failed");
  return data;
}

export function initReplay() {
  const bar = document.getElementById("replay-bar");

  let meta = null;
  let currentStep = 0;
  let playing = null; // "forward" | "backward" | null
  let speed = 1;
  let active = false; // is the Replay tab actually open
  let followAgentId = null;

  const scrubber = h("input", { type: "range", min: "0", max: "0", value: "0", class: "replay-scrubber" });
  const dateTimeEl = h("span", { class: "replay-datetime" }, "");
  const stepLabelEl = h("span", { class: "replay-step-label" }, "");
  const marksEl = h("div", { class: "replay-marks" });
  const speedSelect = h(
    "select",
    { class: "replay-speed" },
    ...SPEEDS.map((s) => h("option", { value: String(s) }, `${s}x`)),
  );
  speedSelect.value = "1";
  const historyPanel = h("div", { class: "replay-history", style: "display:none" });

  // One real play/pause toggle in the middle: ▶ when stopped, ⏸ while playing, and it does
  // what it shows. Play backward (◀) and the single steps (⏮ ⏭) keep symbols that cannot be
  // mistaken for the toggle.
  const toggleBtn = h("button", { id: "replay-toggle", title: "play forward" }, "▶");
  const playBackBtn = h("button", { title: "play backward" }, "◀");
  const stepBackBtn = h("button", { title: "step back" }, "⏮");
  const stepFwdBtn = h("button", { title: "step forward" }, "⏭");
  const liveBtn = h("button", { class: "replay-live-btn" }, "Live");
  const eyeBtn = h("button", { class: "replay-eye-btn" }, "Free camera");
  eyeBtn.disabled = true; // enabled once an agent's bust has been clicked (see replayInspect)

  bar.replaceChildren(
    h(
      "div",
      { class: "replay-track" },
      marksEl,
      scrubber,
    ),
    h(
      "div",
      { class: "replay-controls" },
      stepBackBtn,
      playBackBtn,
      toggleBtn,
      stepFwdBtn,
      speedSelect,
      eyeBtn,
      liveBtn,
      stepLabelEl,
      dateTimeEl,
    ),
    historyPanel,
  );

  function fmtDateTime(ms) {
    if (ms == null) return "(before anything happened)";
    return new Date(ms).toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  async function loadMeta() {
    meta = await api("/api/replay/meta");
    registerAgentColors(meta.agents ?? []);
    scrubber.max = String(meta.lastStep);
  }

  async function renderMarks() {
    if (!meta || meta.lastStep === 0) {
      marksEl.replaceChildren();
      return;
    }
    const halfWindow = Math.floor(MAX_MARKS_WINDOW / 2);
    const from = Math.max(1, currentStep - halfWindow);
    const to = Math.min(meta.lastStep, currentStep + halfWindow);
    const { steps } = await api(`/api/replay/steps?from=${from}&to=${to}`);
    const total = meta.lastStep || 1;
    const children = [];
    for (const s of steps) {
      const pct = (s.step / total) * 100;
      const dot = h("div", {
        class: "replay-mark",
        style: `left:${pct}%; background:${agentColor(s.agentName, s.agentColor)}`,
        title: `#${s.step} ${s.agentName ?? "the world"} ${s.verb}`,
        onclick: () => jumpTo(s.step),
      });
      children.push(dot);
    }
    for (const r of meta.rounds) {
      if (r.firstStep == null) continue;
      const pct = (r.firstStep / total) * 100;
      children.push(
        h("div", {
          class: "replay-round-mark",
          style: `left:${pct}%`,
          title: `round ${r.roundId} starts here`,
          onclick: () => jumpTo(r.firstStep),
        }),
      );
    }
    marksEl.replaceChildren(...children);
  }

  async function applyState(state) {
    await setSceneFromBodies(state.bodies, state.landscapeVersion, state.worldTime);
    setChatMessages(state.chat, meta);
    currentStep = state.step;
    scrubber.value = String(state.step);
    const tod = state.timeOfDay ? ` · ${state.timeOfDay}` : "";
    stepLabelEl.textContent = (state.step === 0 ? "before step 1" : `step ${state.step} / ${meta.lastStep}`) + tod;
    dateTimeEl.textContent = fmtDateTime(state.at);
    window.dispatchEvent(new Event("replay-bar-resize"));
    if (followAgentId != null) {
      // Following an agent through playback (not necessarily eye-view) just means we
      // don't fight the camera - eye mode itself is handled by viewer.js directly.
    }
  }

  async function jumpTo(step) {
    stopPlaying();
    const state = await api(`/api/replay/state?step=${step}`);
    await applyState(state);
    await renderMarks();
  }

  function updateToggle() {
    toggleBtn.textContent = playing ? "⏸" : "▶";
    toggleBtn.title = playing ? "pause" : "play forward";
    toggleBtn.setAttribute("aria-pressed", playing ? "true" : "false");
  }

  function stopPlaying() {
    playing = null;
    updateToggle();
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // "A walk is stored as a path too, so a body glides instead of jumping" - animate the
  // recorded path points for whichever bodies moved this step, scaled by speed, before
  // settling into the full reconstructed state (which also covers anything a path alone
  // wouldn't: an object added/removed/recolored/resized that step).
  async function animateStepPaths(step, direction) {
    const { paths } = await api(`/api/replay/paths?step=${step}`);
    const bodyIds = Object.keys(paths);
    if (bodyIds.length === 0) return;
    let maxDurationMs = 0;
    for (const id of bodyIds) {
      const pts = paths[id];
      if (pts.length) maxDurationMs = Math.max(maxDurationMs, pts[pts.length - 1].tMs);
    }
    const playbackDurationMs = Math.min(2000, maxDurationMs) / speed;
    if (playbackDurationMs < 16) return; // not worth animating, go straight to the state
    const start = performance.now();
    return new Promise((resolve) => {
      function frame(now) {
        const t = Math.min(1, (now - start) / playbackDurationMs);
        const simMs = direction === "forward" ? t * maxDurationMs : (1 - t) * maxDurationMs;
        for (const idStr of bodyIds) {
          const id = Number(idStr);
          const pts = paths[idStr];
          const obj = getObjectForBody(id);
          if (!obj) continue;
          const p = interpolatePath(pts, simMs);
          if (p) obj.position.set(p.x, p.y, p.z);
        }
        if (t < 1) requestAnimationFrame(frame);
        else resolve();
      }
      requestAnimationFrame(frame);
    });
  }

  function interpolatePath(points, atMs) {
    if (points.length === 0) return null;
    if (atMs <= points[0].tMs) return points[0];
    if (atMs >= points[points.length - 1].tMs) return points[points.length - 1];
    for (let i = 1; i < points.length; i++) {
      if (atMs <= points[i].tMs) {
        const a = points[i - 1];
        const b = points[i];
        const span = b.tMs - a.tMs || 1;
        const t = (atMs - a.tMs) / span;
        return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
      }
    }
    return points[points.length - 1];
  }

  async function stepOnce(direction, run = null) {
    const target = direction === "forward" ? currentStep + 1 : currentStep - 1;
    if (target < 0 || target > meta.lastStep) {
      stopPlaying();
      return;
    }
    const stepForPaths = direction === "forward" ? target : currentStep;
    try {
      await animateStepPaths(stepForPaths, direction);
    } catch {
      // no path data, or the body wasn't found in the current scene (e.g. it didn't
      // exist yet going forward) - just fall through to the full state fetch below
    }
    const state = await api(`/api/replay/state?step=${target}`);
    // Paused or switched mid-step? Drop the in-flight step so pause stops immediately.
    if (run && playing !== run) return;
    await applyState(state);
    if (target % 25 === 0 || target === meta.lastStep || target === 0) await renderMarks();
  }

  async function playLoop(direction) {
    // Set the run token BEFORE the first await, so a second tap during the wrap-to-start
    // jump sees playing and pauses instead of starting a second playLoop. The wrap jump is
    // inlined because jumpTo() calls stopPlaying(), which would clobber this run token.
    const run = { direction };
    playing = run;
    updateToggle();
    // open() seeks to the last step, and stepOnce() then hits the end-of-history guard
    // immediately, so pressing play at the end used to look stuck on pause. Start over
    // from the other end instead.
    if (direction === "forward" && currentStep >= meta.lastStep) {
      const state = await api(`/api/replay/state?step=0`);
      if (playing !== run) { updateToggle(); return; } // paused during the jump
      await applyState(state);
      await renderMarks();
    } else if (direction === "backward" && currentStep <= 0) {
      const state = await api(`/api/replay/state?step=${meta.lastStep}`);
      if (playing !== run) { updateToggle(); return; }
      await applyState(state);
      await renderMarks();
    }
    if (playing !== run) { updateToggle(); return; }
    while (playing === run) {
      const before = currentStep;
      await stepOnce(direction, run);
      if (playing !== run) break;
      if (currentStep === before) break; // hit an end
      await sleep(Math.min(MAX_STEP_PAUSE_MS, 300) / speed);
    }
    if (playing === run) playing = null;
    updateToggle(); // also flips back when playback ends by itself at the end of history
  }

  toggleBtn.addEventListener("click", () => {
    if (playing) stopPlaying();
    else playLoop("forward");
  });
  playBackBtn.addEventListener("click", () => playLoop("backward"));
  stepFwdBtn.addEventListener("click", () => {
    stopPlaying();
    stepOnce("forward");
  });
  stepBackBtn.addEventListener("click", () => {
    stopPlaying();
    stepOnce("backward");
  });
  speedSelect.addEventListener("change", () => (speed = Number(speedSelect.value)));
  scrubber.addEventListener("input", () => jumpTo(Number(scrubber.value)));
  liveBtn.addEventListener("click", () => setTab("world"));
  eyeBtn.addEventListener("click", () => {
    if (isEyeFollowing()) {
      clearEyeFollow();
      eyeBtn.textContent = "Free camera";
    } else if (followAgentId != null) {
      setEyeFollow(followAgentId);
      eyeBtn.textContent = "Watching through their eyes";
    }
  });

  // Click an object during playback: its history, with jump-to buttons - who made it,
  // who moved it and when, with a jump to each.
  function replayInspect(body, panel) {
    const strong = h("strong", null, body.kind === "agent" ? `${body.agentName}'s bust` : body.kind === "sign" ? (body.signText ? `a wooden sign saying ${JSON.stringify(body.signText)}` : "a wooden sign with no text") : body.kind === "model" ? `a model named ${body.modelName}` : `${body.color} ${body.kind}`);
    panel.appendChild(strong);
    panel.appendChild(h("button", { class: "replay-history-btn", onclick: () => showHistory(body.id) }, "history"));
    if (body.kind === "agent" && body.agentId != null) {
      followAgentId = body.agentId;
      eyeBtn.disabled = false;
    }
  }
  setInspectHandler(replayInspect);

  async function showHistory(bodyId) {
    const { history } = await api(`/api/replay/object/${bodyId}/history`);
    const rows = history.map((entry) => {
      const label = entry.before == null ? "made" : entry.after.alive === 0 ? "removed" : "changed";
      return h(
        "div",
        { class: "replay-history-row" },
        h("span", null, `${label} by ${entry.agentName ?? "the world"} - ${fmtDateTime(entry.at)}`),
        h("button", { onclick: () => jumpTo(entry.step) }, `jump to #${entry.step}`),
      );
    });
    historyPanel.replaceChildren(h("strong", null, "History"), ...rows, h("button", { class: "replay-history-close", onclick: () => (historyPanel.style.display = "none") }, "×"));
    historyPanel.style.display = "block";
  }

  async function open() {
    active = true;
    setLiveMode(false);
    await loadMeta();
    await jumpTo(meta.lastStep);
  }

  function close() {
    active = false;
    stopPlaying();
    clearEyeFollow();
    followAgentId = null;
    historyPanel.style.display = "none";
    setLiveMode(true);
  }

  return { open, close };
}

function setTab(which) {
  document.dispatchEvent(new CustomEvent("set-tab", { detail: which }));
}
