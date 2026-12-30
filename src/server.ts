import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { db, type AgentRow } from "./db.js";
import { resolveAgentByToken, createAgent } from "./auth.js";
import {
  doWho,
  doMove,
  doTurn,
  doPlace,
  doPlaceModel,
  doSign,
  doSignText,
  doPlaceCheck,
  doPlaceModelCheck,
  doLocate,
  doCarry,
  doBody,
  doOwnBody,
  doRemove,
  doPush,
  doRespawn,
  doChat,
  recentChat,
  lookWordList,
  doGive,
  doInventory,
  doIssueLicence,
  doGiveLicence,
  doSwapOffer,
  doSwapAccept,
  doSwapWithdraw,
  doSwapDecline,
  doSwapList,
  parseSwapItems,
  doRetireModel,
  doWallet,
  doSpace,
  doBuySpace,
  doPay,
  doBuy,
  doSetPrice,
  doOutsidePayment,
  payStartingLogs,
  seedStartingLogs,
  findAgentByNameOrId,
  lookReplyMessage,
  recordLook,
  ensureBodyRecorded,
  setLastLookImage,
  getLastLookImage,
  openRound,
  currentWorldTime,
  aliveBodies,
  agentBody,
  logAction,
  lookImageClearCountValue,
  ActionError,
} from "./world-state.js";
import { parseWorldTime, timeOfDayLabel } from "./world-time.js";
import { buildTerrainPayload, LANDSCAPE_VERSION } from "./terrain.js";
import { addModel, listModels, addMotion, clearMotion, ModelError } from "./models.js";
import { ModelValidationError } from "./glb-validate.js";
import { renderPicture, renderPictureWithin, renderDesignPicture, closeBrowser, LOOK_PICTURE_BUDGET_MS } from "./render.js";
import { builtinModelName, normalizeBuiltinShapeName } from "./builtin-shapes.js";
import {
  resolveDesign,
  listDesignsForSale,
  designCachePath,
  formatSingleDesignSummary,
  formatForSaleSummary,
} from "./designs.js";
import { initPhysics } from "./physics.js";
import { ALLOWED_HOSTS, HTTP_HOST, HTTP_PORT, WEB_DIR, RENDERS_DIR, MODELS_DIR, PICTURE_MAX_PITCH_DEGREES } from "./config.js";
import { bodyToSceneView, allAgentsById } from "./scene-view.js";
import { registerReplayRoutes } from "./replay-routes.js";

await initPhysics();
fs.mkdirSync(RENDERS_DIR, { recursive: true });
fs.mkdirSync(MODELS_DIR, { recursive: true });
// Starting logs for every agent already in the world that has no start entry yet (new
// agents are paid when they are created). Idempotent - a restart inserts nothing (each
// entry has its own ref).
try {
  const seeded = seedStartingLogs();
  if (seeded > 0) console.log(`money: wrote ${seeded} starting ledger entries`);
} catch (err) {
  console.error("money: could not seed starting logs", err);
}

const app = express();

// ---- Host check: only answer to localhost and the names the world was told to accept ----
// A web page on another site can point its own name at 127.0.0.1 (DNS rebinding) and
// have the browser reach a server running on this machine - but the browser must still
// send that site's name in the Host header, so checking Host closes the door. This runs
// before anything else, body parsing included.
const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "::1", "[::1]"];
function isLoopbackHost(h: string): boolean {
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}
// A world opened to the network (WORLD_HOST is not localhost) also accepts a plain IP
// address as Host: DNS always sends a name, so this stays safe, and a phone or a sandbox
// that just uses the address works.
const ACCEPT_ANY_IP = !isLoopbackHost(HTTP_HOST);
function isIpLiteral(hostname: string): boolean {
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return net.isIP(bare) !== 0;
}
const ALLOWED_HOSTNAMES = (() => {
  const allowed = new Set<string>(LOOPBACK_HOSTNAMES);
  for (const h of ALLOWED_HOSTS) allowed.add(h);
  if (HTTP_HOST && HTTP_HOST !== "0.0.0.0" && HTTP_HOST !== "::") allowed.add(HTTP_HOST.toLowerCase());
  return allowed;
})();
/** The hostname out of a Host header ("example.org:8478" -> "example.org"). */
function hostnameOfHostHeader(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end > 0 ? h.slice(0, end + 1) : h;
  }
  const colon = h.lastIndexOf(":");
  return colon > 0 ? h.slice(0, colon) : h;
}
function hostnameAllowed(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  return ALLOWED_HOSTNAMES.has(h) || (ACCEPT_ANY_IP && isIpLiteral(h));
}
app.use((req, res, next) => {
  const host = req.headers.host;
  if (!host || !hostnameAllowed(hostnameOfHostHeader(host))) {
    // the accepted names stay in the server's own log, never in an answer to a stranger
    res.status(403).json({ ok: false, error: "this world does not answer to that host name" });
    return;
  }
  next();
});

// 8mb, not the 100kb default: a request can carry a base64 PNG (up to 5MB raw) inside
// its JSON body.
app.use(express.json({ limit: "8mb" }));

// Static: the viewer page and its scene-building code, plus the three.js files it
// imports and the exported bust models. Nothing else from node_modules is served.
app.use(express.static(WEB_DIR, { maxAge: "10m" }));
app.use(
  "/node_modules/three",
  express.static(path.join(WEB_DIR, "..", "node_modules", "three"), { maxAge: "1h" }),
);
app.use("/renders", express.static(RENDERS_DIR));
// Uploaded models' raw .glb bytes - unauthenticated, same as the bust models already
// served from web/models/: this world has no viewing auth at all ("home network only"),
// only an action-writing one.
app.use("/uploaded-models", express.static(MODELS_DIR));

function broadcastChanged() {
  const msg = JSON.stringify({ type: "changed" });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) client.send(msg);
  }
}

registerReplayRoutes(app);

// ---- Scene & terrain JSON, consumed by the viewer and by render.html via puppeteer ----
app.get("/api/scene", (_req, res) => {
  const agentsById = allAgentsById();
  const bodies = aliveBodies().map((b) => bodyToSceneView(b, agentsById));
  const worldTime = currentWorldTime();
  res.json({ bodies, landscapeVersion: LANDSCAPE_VERSION, worldTime, timeOfDay: timeOfDayLabel(worldTime) });
});

app.get("/api/terrain", (req, res) => {
  const v = req.query.version != null ? num(req.query.version, LANDSCAPE_VERSION) : LANDSCAPE_VERSION;
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.json(buildTerrainPayload(v));
});

app.get("/api/who", (_req, res) => res.json(doWho()));

app.get("/api/chat", (_req, res) => res.json({ messages: recentChat(100) }));

// ---- The one endpoint every agent action goes through. Identity comes only from the
// Authorization header's token - never from a body field - so no request can act as an
// agent it does not hold the token for. ----
app.post("/api/act", async (req, res) => {
  const token = bearerToken(req);
  const agent = resolveAgentByToken(token);
  if (!agent) {
    res.status(401).json({ ok: false, error: "unknown or missing token" });
    return;
  }
  // An observer token only watches: it cannot act, and no endpoint here ever accepted one.
  if (agent.is_observer) {
    res.status(403).json({ ok: false, error: "observer tokens can't act - the world viewer is watch-only" });
    return;
  }
  const { verb, args } = req.body as { verb: string; args?: Record<string, unknown> };
  const a = args ?? {};
  try {
    let result: unknown;
    let mutated = true;
    switch (verb) {
      case "look": {
        // look prints the word list and nothing
        // else - no image field in this response at all. The picture itself is a
        // separate free verb (`world picture`, GET /api/picture below) that re-serves
        // this same render's raw bytes, which is what makes it reach a wackypub agent
        // as an image (a tool whose stdout IS image bytes becomes an image scratchpad;
        // mixing that with any JSON/text would break the detection).
        // whatIsInView's own ensureBody call
        // would otherwise be the one body-creation in this whole world that happens
        // outside a recorded transaction (look is free, so it skips runRecordedAction
        // entirely) - calling this first makes sure a first-ever `look` still gets its
        // body-creation recorded as its own step.
        const body = ensureBodyRecorded(agent);
        // The words do not depend on the picture: if rendering is slow, queued or
        // fails (renderer off, Chrome down), `look` still answers with the words
        // and says so in one line, and no action is charged either way.
        // The words never wait more than the budget for the picture. If it is
        // still rendering, answer now with one line saying so; the render keeps
        // going and is cached when it lands, for the next `world picture` - but
        // only if it is still the current view: if the agent has acted since
        // this picture was started (or the cache was cleared), the late picture
        // is out of date and is thrown away rather than counting as the newest.
        let pictureNote: string | null = null;
        const startedAtLogId = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0;
        const startedAtClearCount = lookImageClearCountValue();
        // One store for both the in-budget and the late path: keep the picture
        // only if nothing was logged since it started and the cache is still
        // empty. recordLook logs no action_log row, so a late render is not
        // invalidated by the look that started it; a real action (turn, move)
        // logged after the start still discards it.
        const cacheIfCurrent = (imagePath: string) => {
          const latest = (db.prepare("SELECT MAX(id) as m FROM action_log").get() as { m: number | null }).m ?? 0;
          const row = db.prepare("SELECT last_look_image_path FROM agents WHERE id = ?").get(agent.id) as { last_look_image_path: string | null } | undefined;
          if (latest === startedAtLogId && lookImageClearCountValue() === startedAtClearCount && !row?.last_look_image_path) setLastLookImage(agent.id, imagePath);
        };
        const imagePath = await renderPictureWithin(
          { eyeAgentId: agent.id },
          LOOK_PICTURE_BUDGET_MS,
          (path, err) => {
            if (err) console.error(err);
            if (path) cacheIfCurrent(path);
          },
        );
        if (imagePath) cacheIfCurrent(imagePath);
        else pictureNote = "picture not ready - the words above are current; try `world picture` again in a moment";
        const { changesSinceYourLastAction, notices, noticeCount } = recordLook(agent, { allChanges: a.changes === true });
        // "a few named places... `look` mentions the
        // nearest one" - re-fetched from the body the look itself just confirmed/created,
        // not the (possibly stale) one ensureBodyRecorded returned before any physics.
        // lookMessage also adds the edge warning once the island edge is close.
        const freshBody = agentBody(agent.id) ?? body;
        result = {
          ok: true,
          message: pictureNote ? `${lookReplyMessage(agent, freshBody, notices)}
${pictureNote}` : lookReplyMessage(agent, freshBody, notices),
          changesSinceYourLastAction: changesSinceYourLastAction.slice(noticeCount),
          wordList: lookWordList(agent),
        };
        mutated = false;
        break;
      }
      case "who":
        result = { ok: true, ...doWho() };
        mutated = false;
        break;
      case "move":
        result = doMove(agent, str(a.direction) as any, num(a.distance, 2));
        break;
      case "turn":
        result = doTurn(agent, num(a.degrees, 45));
        break;
      case "sign": {
        const text = str(a.text);
        result = a.bodyId == null
          ? doSign(agent, text, num(a.distanceAhead, 3))
          : doSignText(agent, num(a.bodyId, 0), text);
        break;
      }
      case "place": {
        // `--model <name>` places an uploaded
        // model instead of a primitive box/sphere - same verb, branched on which flags
        // were given (world place --model <name>, with scale and turn).
        // `--check` is the free look-alike - it
        // makes the same checks and says where the thing would come to rest, without
        // charging an action or writing anything.
        const check = a.check === true || a.check === "true";
        if (a.model) {
          result = check
            ? doPlaceModelCheck(agent, str(a.model), num(a.scale, 1), num(a.turn, 0), num(a.distanceAhead, 2), str(a.color) || undefined)
            : doPlaceModel(agent, str(a.model), num(a.scale, 1), num(a.turn, 0), num(a.distanceAhead, 2), str(a.color) || undefined);
        } else {
          const shapeKind = (str(a.shapeKind) as any) || "box";
          const size = { x: num(a.sizeX, 1), y: num(a.sizeY, 1), z: num(a.sizeZ, 1) };
          const color = str(a.color) || "#cccccc";
          result = check
            ? doPlaceCheck(agent, shapeKind, size, color, num(a.distanceAhead, 2))
            : doPlace(agent, shapeKind, size, color, num(a.distanceAhead, 2));
        }
        if (check) mutated = false;
        break;
      }
      case "locate":
        // free: your own things with #id, distance and compass direction
        result = doLocate(agent, { bodyId: refNumber(a.bodyId, 0), number: refNumber(a.number, 0) });
        mutated = false;
        break;
      case "carry":
        // the target may be a look number (`--number N`) or a body id (`--bodyId N`, or
        // the same written "#145" anywhere a target token goes)
        result = doCarry(
          agent,
          { bodyId: refNumber(a.bodyId, -1), number: refNumber(a.number, 0) },
          num(a.x, 0),
          num(a.z, 0),
          num(a.turn, 0),
        );
        break;
      case "body": {
        if (a.own === true || a.own === "true") {
          result = doOwnBody(agent);
          break;
        }
        const shape = a.shapeKind ? normalizeBuiltinShapeName(str(a.shapeKind)) : null;
        if (a.shapeKind && !shape) throw new ActionError(`unknown shape kind "${str(a.shapeKind)}"`);
        result = doBody(agent, shape ? builtinModelName(shape) : str(a.model), num(a.scale, 1), str(a.color) || undefined);
        break;
      }
      case "remove":
        result = doRemove(agent, { bodyId: refNumber(a.bodyId, 0), number: refNumber(a.number, 0) });
        break;
      case "give": {
        const receiver = findAgentByNameOrId(str(a.to) || "");
        if (!receiver) {
          res.status(404).json({ ok: false, error: `no such agent: ${str(a.to) || "(none given)"}` });
          return;
        }
        result = doGive(agent, receiver, { bodyId: refNumber(a.bodyId, 0), number: refNumber(a.number, 0) });
        break;
      }
      case "push":
        result = doPush(agent, num(a.bodyId, -1), str(a.direction) as any, num(a.strength, 3));
        break;
      case "respawn":
        result = doRespawn(agent);
        break;
      case "chat":
        result = doChat(agent, agent.name, str(a.message));
        break;
      // ---- Model catalog (free, not round-budgeted - uploading is free) ----
      case "model-add": {
        const glb = Buffer.from(str(a.glbBase64), "base64");
        const lightObj = (a.light && typeof a.light === "object" ? (a.light as Record<string, unknown>) : null);
        const lightInput = lightObj ?? {
          color: a.lightColor ?? a["light-color"],
          strength: a.lightStrength ?? a["light-strength"],
          reach: a.lightReach ?? a["light-reach"],
        };
        const { model, version, parts, light } = addModel(agent, str(a.name), glb, lightInput);
        result = {
          ok: true,
          message: `uploaded ${model.name} v${version.version}`,
          changesSinceYourLastAction: [],
          triangleCount: version.triangle_count,
          naturalSize: { x: version.natural_size_x, y: version.natural_size_y, z: version.natural_size_z },
          // The reply states the size and lists the parts so a stray backdrop is easy
          // to notice - a 12m backdrop around a <0.5m body is exactly the mistake this
          // is meant to catch before the file ever stands on the island.
          parts,
          ...(light ? { light } : {}),
        };
        mutated = false;
        break;
      }
      case "model-list":
        result = { ok: true, message: "", changesSinceYourLastAction: [], models: listModels() };
        mutated = false;
        break;
      case "model-remove": {
        // retiring a model removes the copies the maker
        // owns. Without --yes it is a free question that says how many of the maker's
        // things will go; with --yes it is one action and one recorded step.
        const confirmed = a.yes === true;
        result = doRetireModel(agent, str(a.name), confirmed);
        mutated = confirmed;
        break;
      }
      case "model-motion": {
        // Free, no action. The maker uploads the same design with only motion
        // settings added or changed; --clear takes the motion off again.
        if (a.clear === true) {
          const cleared = clearMotion(agent, str(a.name));
          logAction(agent.id, "model-motion-clear", { modelName: cleared.model.name });
          result = {
            ok: true,
            message: `took the motion off ${cleared.model.name} v${cleared.version.version}`,
            changesSinceYourLastAction: [],
          };
        } else {
          const { model, version, declarations, updatedVersions, unmatchedVersions } = addMotion(agent, str(a.name), Buffer.from(str(a.glbBase64), "base64"));
          logAction(agent.id, "model-motion", { modelName: model.name, versions: updatedVersions, count: declarations.length });
          result = {
            ok: true,
            message: `${model.name} now has gentle motion (${declarations.length} part${declarations.length === 1 ? "" : "s"}) on v${updatedVersions.join(", v")}${unmatchedVersions.length ? ` - versions v${unmatchedVersions.join(", v")} don't match this file, so upload the motion file for those too` : ""}`,
            changesSinceYourLastAction: [],
            motion: declarations,
            updatedVersions,
            unmatchedVersions,
          };
        }
        // A motion change is not a world mutation (positions, owners, physics
        // are untouched), but open viewers must rebuild to pick it up - so
        // broadcast "changed" without charging an action.
        broadcastChanged();
        mutated = false;
        break;
      }
      case "inventory":
        result = doInventory(agent);
        mutated = false;
        break;
      case "licence-issue": {
        const receiver = findAgentByNameOrId(str(a.to) || "");
        if (!receiver) {
          res.status(404).json({ ok: false, error: `no such agent: ${str(a.to) || "(none given)"}` });
          return;
        }
        result = doIssueLicence(agent, receiver, str(a.model));
        break;
      }
      case "licence-give": {
        const receiver = findAgentByNameOrId(str(a.to) || "");
        if (!receiver) {
          res.status(404).json({ ok: false, error: `no such agent: ${str(a.to) || "(none given)"}` });
          return;
        }
        result = doGiveLicence(agent, receiver, str(a.model));
        break;
      }
      case "swap-offer": {
        const receiver = findAgentByNameOrId(str(a.to) || "");
        if (!receiver) {
          res.status(404).json({ ok: false, error: `no such agent: ${str(a.to) || "(none given)"}` });
          return;
        }
        result = doSwapOffer(agent, receiver, parseSwapItems(a.give), parseSwapItems(a.want));
        break;
      }
      case "swap-accept":
        result = doSwapAccept(agent, num(a.id, -1));
        break;
      case "swap-withdraw":
        result = doSwapWithdraw(agent, num(a.id, -1));
        break;
      case "swap-decline":
        result = doSwapDecline(agent, num(a.id, -1));
        break;
      case "swap-list":
        result = { ok: true, ...doSwapList(agent), changesSinceYourLastAction: [] };
        mutated = false;
        break;
      case "wallet":
        result = doWallet(agent);
        mutated = false;
        break;
      case "space":
        result = doSpace(agent);
        mutated = false;
        break;
      case "space-buy":
        result = doBuySpace(agent, a.logs ?? a.price);
        break;
      case "pay": {
        const receiver = findAgentByNameOrId(str(a.to) || "");
        if (!receiver) {
          res.status(404).json({ ok: false, error: `no such agent: ${str(a.to) || "(none given)"}` });
          return;
        }
        result = doPay(agent, receiver, a.logs, a.reason ?? a.for);
        break;
      }
      case "buy":
        result = doBuy(agent, a.target ?? a.ref ?? "", a.logs ?? a.price);
        break;
      case "price":
        result = doSetPrice(agent, a.target ?? a.ref ?? "", a.logs ?? a.price);
        break;
      default:
        res.status(400).json({ ok: false, error: `unknown verb: ${verb}` });
        return;
    }
    if (mutated) broadcastChanged();
    res.json(result);
  } catch (err) {
    if (err instanceof ActionError) {
      res.status(409).json({ ok: false, error: err.message });
    } else if (err instanceof ModelError || err instanceof ModelValidationError) {
      res.status(400).json({ ok: false, error: err.message });
    } else {
      console.error(err);
      res.status(500).json({ ok: false, error: "internal error" });
    }
  }
});

/** `?up=N` tilts the camera N degrees up, `?down=N` N degrees down - for this one
 * picture only; neither means straight ahead. At most PICTURE_MAX_PITCH_DEGREES either
 * way, a positive number, and not both at once. */
function parsePicturePitch(query: Record<string, unknown>): { pitch: number } | { error: string } {
  const hasUp = query.up != null && query.up !== "";
  const hasDown = query.down != null && query.down !== "";
  if (!hasUp && !hasDown) return { pitch: 0 };
  if (hasUp && hasDown) return { error: "give --up or --down, not both" };
  const raw = Number(hasUp ? query.up : query.down);
  if (!Number.isFinite(raw)) return { error: "--up/--down must be a number of degrees" };
  if (raw < 0) return { error: "--up/--down take a positive number of degrees" };
  if (raw > PICTURE_MAX_PITCH_DEGREES) {
    return { error: `picture pitch is at most ${PICTURE_MAX_PITCH_DEGREES} degrees up or down` };
  }
  const pitch = Math.round((hasUp ? raw : -raw) * 100) / 100;
  return { pitch };
}

// Free, same as `look` - re-serves the exact bytes from the agent's last look rather
// than re-rendering (still free, the same moment and the same view as the last look).
// A separate GET endpoint, not part of /api/act's JSON envelope, because the response
// body here IS the raw PNG - mixing that with JSON is exactly what would break a
// wackypub tool's stdout-is-image-bytes detection (see bin/world.mjs's `picture`).
// `?up=`/`?down=` tilt one picture; the cached render is only reused for the same angle.
function sendRenderError(res: express.Response, err: unknown): void {
  console.error(err);
  // Never "internal error": say what actually happened so the caller knows
  // whether to retry (queue full, renderer off) or ask someone to look.
  const message = err instanceof Error ? err.message : "the picture could not be drawn";
  if (message.includes("queue is full")) {
    res.status(429).json({ ok: false, error: message });
  } else if (message.includes("renderer is unavailable")) {
    res.status(503).json({ ok: false, error: `${message} - pictures are off right now; look still works` });
  } else {
    res.status(500).json({ ok: false, error: `the picture could not be drawn (${message})` });
  }
}

app.get("/api/picture", async (req, res) => {
  const token = bearerToken(req);
  const agent = resolveAgentByToken(token);
  if (!agent) {
    res.status(401).json({ ok: false, error: "unknown or missing token" });
    return;
  }
  if (agent.is_observer) {
    res.status(403).json({ ok: false, error: "observer tokens have no picture - watch the viewer page instead" });
    return;
  }
  const parsedPitch = parsePicturePitch(req.query as Record<string, unknown>);
  if ("error" in parsedPitch) {
    res.status(400).json({ ok: false, error: parsedPitch.error });
    return;
  }
  const pitch = parsedPitch.pitch;
  try {
    let imagePath = getLastLookImage(agent.id, pitch);
    if (!imagePath || !fs.existsSync(imagePath)) {
      ensureBodyRecorded(agent);
      imagePath = await renderPicture({ eyeAgentId: agent.id, pitchDegrees: pitch });
      setLastLookImage(agent.id, imagePath, pitch);
    }
    res.sendFile(imagePath);
  } catch (err) {
    sendRenderError(res, err);
  }
});

// Read-only catalog metadata used by web/design-render.html to draw studio previews.
app.get("/api/design-render-data", (req, res) => {
  if (req.query.forSale === "1" || req.query.forSale === "true") {
    const page = req.query.page != null && req.query.page !== "" ? Number(req.query.page) : 1;
    const result = listDesignsForSale(page);
    if (!result.ok) {
      res.status(400).json({ ok: false, error: result.error });
      return;
    }
    res.json({ ok: true, mode: "for-sale", ...result.data });
    return;
  }
  const resolved = resolveDesign(String(req.query.name ?? ""));
  if (!resolved.ok) {
    res.status(404).json({ ok: false, error: resolved.error, suggestions: resolved.suggestions });
    return;
  }
  res.json({ ok: true, mode: "single", design: resolved.design });
});

// Free, read-only design previews.
// Same raw-PNG handoff as /api/picture so sandboxed agents receive an image scratchpad;
// plain-text details ride alongside in X-Design-Summary (base64 UTF-8).
app.get("/api/design", async (req, res) => {
  const token = bearerToken(req);
  const agent = resolveAgentByToken(token);
  if (!agent) {
    res.status(401).json({ ok: false, error: "unknown or missing token" });
    return;
  }
  const forSale = req.query.forSale === "1" || req.query.forSale === "true";
  const rawName = typeof req.query.name === "string" ? req.query.name.trim() : "";
  if (forSale && rawName) {
    res.status(400).json({ ok: false, error: "give either a design name or --for-sale, not both" });
    return;
  }
  try {
    if (forSale) {
      const page = req.query.page != null && req.query.page !== "" ? Number(req.query.page) : 1;
      const result = listDesignsForSale(page);
      if (!result.ok) {
        res.status(400).json({ ok: false, error: result.error });
        return;
      }
      if (result.data.total === 0) {
        res.json({ ok: true, empty: true, message: "no designs are for sale right now" });
        return;
      }
      const { imagePath, cacheHit } = await renderDesignPicture({
        query: `mode=for-sale&page=${result.data.page}`,
        cachePath: designCachePath(result.data.cacheKey),
      });
      const summary = formatForSaleSummary(result.data);
      res.setHeader("Content-Type", "image/png");
      res.setHeader("X-Design-Summary", Buffer.from(summary, "utf8").toString("base64"));
      res.setHeader("X-Design-Cache", cacheHit ? "hit" : "miss");
      res.setHeader("X-Design-Page", String(result.data.page));
      res.setHeader("X-Design-Total-Pages", String(result.data.totalPages));
      res.sendFile(imagePath);
      return;
    }

    const resolved = resolveDesign(rawName);
    if (!resolved.ok) {
      res.status(404).json({ ok: false, error: resolved.error, suggestions: resolved.suggestions });
      return;
    }
    const { design } = resolved;
    const { imagePath, cacheHit } = await renderDesignPicture({
      query: `mode=single&name=${encodeURIComponent(design.name)}`,
      cachePath: designCachePath(design.cacheKey),
    });
    const summary = formatSingleDesignSummary(design);
    res.setHeader("Content-Type", "image/png");
    res.setHeader("X-Design-Summary", Buffer.from(summary, "utf8").toString("base64"));
    res.setHeader("X-Design-Cache", cacheHit ? "hit" : "miss");
    res.sendFile(imagePath);
  } catch (err) {
    sendRenderError(res, err);
  }
});

// ---- Admin-only (bin/world-admin.mjs), not reachable with an agent token ----
app.post("/api/admin/open-round", (req, res) => {
  if (!isAdmin(req)) {
    res.status(401).json({ ok: false, error: "admin token required" });
    return;
  }
  const body = (req.body as Record<string, unknown>) ?? {};
  let explicitTime: number | undefined;
  if (body.worldTime != null && body.worldTime !== "") {
    const parsed = parseWorldTime(body.worldTime);
    if (parsed == null) {
      res.status(400).json({ ok: false, error: "worldTime must be morning, daytime, evening, night, or a number 0..1" });
      return;
    }
    explicitTime = parsed;
  }
  const roundId = openRound(Number(body.actionsPerAgent) || undefined, explicitTime);
  const worldTime = currentWorldTime();
  broadcastChanged();
  res.json({ ok: true, roundId, worldTime, timeOfDay: timeOfDayLabel(worldTime) });
});

// Money from outside the world: start, prize, job,
// review, allowance. Needs a kind, a reason and a unique reference - the same reference
// twice does nothing the second time.
app.post("/api/admin/pay-outside", (req, res) => {
  if (!isAdmin(req)) {
    res.status(401).json({ ok: false, error: "admin token required" });
    return;
  }
  const body = (req.body as Record<string, unknown>) ?? {};
  try {
    const result = doOutsidePayment({
      toAgentName: String(body.to ?? body.agent ?? ""),
      logs: body.logs ?? body.amount,
      kind: String(body.kind ?? ""),
      reason: String(body.reason ?? body.for ?? ""),
      ref: String(body.ref ?? ""),
    });
    if (!result.duplicate) broadcastChanged();
    res.json(result);
  } catch (err) {
    if (err instanceof ActionError) {
      res.status(400).json({ ok: false, error: err.message });
    } else {
      throw err;
    }
  }
});

app.post("/api/admin/create-agent", (req, res) => {
  if (!isAdmin(req)) {
    res.status(401).json({ ok: false, error: "admin token required" });
    return;
  }
  const { name, isObserver, bustModel, color } = req.body as {
    name: string;
    isObserver?: boolean;
    bustModel?: string;
    color?: string;
  };
  try {
    const { agent, token } = createAgent({ name, isObserver, bustModel, color });
    // the starting logs come with the agent, not at the next restart
    if (!isObserver) payStartingLogs(agent);
    res.json({ ok: true, agent: { id: agent.id, name: agent.name }, token });
  } catch (err) {
    res.status(409).json({ ok: false, error: `could not create agent: ${(err as Error).message}` });
  }
});

function bearerToken(req: express.Request): string | undefined {
  const h = req.header("authorization");
  if (h?.startsWith("Bearer ")) return h.slice("Bearer ".length);
  return undefined;
}

// Every error ends as JSON, never Express's default HTML error page - this is an API
// agents parse, and an HTML stack trace is also something no caller should see.
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(500).json({ ok: false, error: "internal error" });
});

const ADMIN_TOKEN = process.env.WORLD_ADMIN_TOKEN ?? "";
if (!ADMIN_TOKEN) {
  console.warn("WORLD_ADMIN_TOKEN is not set - admin endpoints (open-round, create-agent) will refuse everything");
}
/** Constant-time token comparison: both sides are hashed to a fixed length first, so
 * neither the content nor the length of the admin token leaks through timing. */
function tokensMatch(given: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(given, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}
function isAdmin(req: express.Request): boolean {
  const token = bearerToken(req);
  return !!token && !!ADMIN_TOKEN && tokensMatch(token, ADMIN_TOKEN);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}
/** A target reference for remove/give/carry: a plain number is the look number in
 * `world look`'s list; an id written as "#145" (the way look shows it) is the body id
 * itself. A plain `--bodyId 145` has always been a literal id and stays one. */
function refNumber(v: unknown, fallback: number): number {
  if (v == null) return fallback;
  const s = String(v).trim();
  if (!s) return fallback;
  const n = Number(s.startsWith("#") ? s.slice(1) : s);
  return Number.isFinite(n) ? n : fallback;
}

function num(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

const server = http.createServer(app);
// The live connection gets the same check as the Host header: a page's Origin must be
// one of our names (a browser always sends it); a client that sends no Origin at all
// still has to name an allowed Host.
const wss = new WebSocketServer({
  server,
  path: "/ws",
  verifyClient: (info, done) => {
    const origin = info.origin;
    if (!origin) {
      const host = info.req.headers.host;
      const ok = !!host && hostnameAllowed(hostnameOfHostHeader(String(host)));
      done(ok, ok ? undefined : 403, ok ? undefined : "host not allowed");
      return;
    }
    let ok = false;
    try {
      ok = hostnameAllowed(new URL(origin).hostname.toLowerCase());
    } catch {
      ok = false;
    }
    done(ok, ok ? undefined : 403, ok ? undefined : "origin not allowed");
  },
});

server.listen(HTTP_PORT, HTTP_HOST, () => {
  console.log(`wackyworld listening on ${HTTP_HOST}:${HTTP_PORT}`);
  console.log(
    `host names accepted: ${[...ALLOWED_HOSTNAMES].join(", ")}${ACCEPT_ANY_IP ? ", and any plain IP address" : ""}`,
  );
  if (!isLoopbackHost(HTTP_HOST)) {
    console.warn(
      `warning: listening on ${HTTP_HOST} - other machines that can reach this address can see and use this world; set WORLD_HOST=127.0.0.1 to keep it on this machine only`,
    );
  }
});

// Stopping the world: close the live connections and any open requests, end our own
// Chrome, and exit after at most 5 seconds whatever else is still hanging on - a viewer
// left open must never keep the server alive.
const SHUTDOWN_DEADLINE_MS = 4500;
let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`stopping (${signal})`);
  const deadline = setTimeout(() => process.exit(0), SHUTDOWN_DEADLINE_MS);
  deadline.unref();
  for (const client of wss.clients) {
    try {
      client.terminate();
    } catch {}
  }
  wss.close();
  server.close(() => {
    void closeBrowser()
      .catch(() => {})
      .finally(() => process.exit(0));
  });
  server.closeIdleConnections();
  server.closeAllConnections();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
