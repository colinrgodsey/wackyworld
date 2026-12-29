// read-only HTTP surface for playback. No
// auth, same as /api/scene/who/chat - this world has no viewing auth at all, only an
// action-writing one, and playback only ever reads: it never affects the live world,
// and agents can keep playing meanwhile - these routes never touch a single
// write-capable table.
import express from "express";
import { db } from "./db.js";
import { getMeta, reconstructAt, listSteps, pathsForStep, bodyHistory } from "./replay-read.js";
import { bodyToSceneView, allAgentsById } from "./scene-view.js";

function num(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function registerReplayRoutes(app: express.Express): void {
  app.get("/api/replay/meta", (_req, res) => {
    res.json({ ok: true, ...getMeta() });
  });

  app.get("/api/replay/state", (req, res) => {
    const step = num(req.query.step, 0);
    const state = reconstructAt(step);
    const agentsById = allAgentsById();
    const bodies = state.bodies.filter((b) => b.alive === 1).map((b) => bodyToSceneView(b, agentsById));
    // "The real date and time are always shown" - the real wall-clock moment this step
    // actually happened, not the playback session's own clock.
    const at = state.step > 0 ? (db.prepare("SELECT at FROM action_log WHERE id = ?").get(state.step) as { at: number } | undefined)?.at ?? null : null;
    res.json({
      ok: true,
      step: state.step,
      at,
      landscapeVersion: state.landscapeVersion,
      worldTime: state.worldTime,
      timeOfDay: state.timeOfDay,
      bodies,
      chat: state.chat,
    });
  });

  app.get("/api/replay/steps", (req, res) => {
    const from = num(req.query.from, 1);
    const to = num(req.query.to, from);
    res.json({ ok: true, steps: listSteps(from, to) });
  });

  app.get("/api/replay/paths", (req, res) => {
    const step = num(req.query.step, 0);
    res.json({ ok: true, paths: pathsForStep(step) });
  });

  app.get("/api/replay/object/:id/history", (req, res) => {
    const id = num(req.params.id, -1);
    res.json({ ok: true, history: bodyHistory(id) });
  });
}
