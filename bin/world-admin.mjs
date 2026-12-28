#!/usr/bin/env node
// Admin-only operations: opening a round, and minting a new agent + token. Never used
// by an agent's own `world` command - a separate credential (WORLD_ADMIN_TOKEN) gates it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const baseUrl = process.env.WORLD_URL || "http://127.0.0.1:8478";
const adminToken = process.env.WORLD_ADMIN_TOKEN;
if (!adminToken) {
  console.error("world-admin: set WORLD_ADMIN_TOKEN");
  process.exit(2);
}

const [cmd, ...rest] = process.argv.slice(2);

async function post(path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    console.error(`world-admin: ${data.error || res.statusText}`);
    process.exit(1);
  }
  return data;
}

if (cmd === "open-round") {
  let actionsPerAgent;
  let worldTime;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--time" && rest[i + 1] != null) {
      worldTime = rest[++i];
    } else if (!rest[i].startsWith("--") && actionsPerAgent === undefined) {
      actionsPerAgent = Number(rest[i]);
    }
  }
  const r = await post("/api/admin/open-round", { actionsPerAgent, ...(worldTime != null ? { worldTime } : {}) });
  console.log(`round ${r.roundId} opened (${r.timeOfDay}, worldTime=${r.worldTime})`);
} else if (cmd === "pay-outside") {
  // Money from outside the world: start, prize, job, review, allowance. Needs a kind, a
  // reason and a unique reference (the same reference twice does nothing the second time).
  const to = rest[0];
  const logs = rest[1];
  const flags = {};
  for (let i = 2; i < rest.length; i++) {
    const m = /^--([a-z-]+)$/.exec(rest[i]);
    if (m && rest[i + 1] != null) flags[m[1]] = rest[++i];
    else if (m) flags[m[1]] = "true";
  }
  if (!to || !logs || !flags.kind || !(flags.for || flags.reason) || !flags.ref) {
    console.error('usage: world-admin pay-outside <agent> <logs> --kind start|prize|job|review|allowance --for "reason" --ref <unique-ref>');
    process.exit(2);
  }
  const r = await post("/api/admin/pay-outside", {
    to,
    logs: Number(logs),
    kind: flags.kind,
    reason: flags.for || flags.reason,
    ref: flags.ref,
  });
  console.log(r.message || (r.duplicate ? "already paid - nothing done" : "paid"));
} else if (cmd === "create-agent") {
  // The token is a secret: by default it goes into a private file (mode 0600) and only
  // the path is printed. `--print-token` puts it on the terminal too, for an operator who
  // really wants that.
  let name = null;
  let color;
  let bustModel;
  let tokenFile = null;
  let printToken = false;
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--print-token") printToken = true;
    else if (rest[i] === "--token-file" && rest[i + 1] != null) tokenFile = rest[++i];
    else if (!rest[i].startsWith("--")) positional.push(rest[i]);
  }
  [name, color, bustModel] = positional;
  if (!name) {
    console.error("usage: world-admin create-agent <name> [color] [bustModelFile] [--token-file <path>] [--print-token]");
    process.exit(2);
  }
  const safeName = String(name).replace(/[^a-zA-Z0-9._-]/g, "_");
  const outPath =
    tokenFile || path.join(process.env.WORLD_TOKENS_DIR || path.join(REPO_ROOT, "tokens"), `${safeName}.token`);
  // Check the token can be written BEFORE the agent exists: a token file is never
  // overwritten (two names can map to the same file name), and an agent is never
  // created with nowhere to put its token.
  const outDir = path.dirname(outPath);
  if (fs.existsSync(outPath)) {
    console.error(`refusing: ${outPath} already exists - a token file is never overwritten (pick another name or pass --token-file <path>)`);
    process.exit(2);
  }
  try {
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    fs.accessSync(outDir, fs.constants.W_OK);
  } catch (err) {
    console.error(`refusing: cannot write to ${outDir} (${err.message})`);
    process.exit(2);
  }
  let r;
  try {
    r = await post("/api/admin/create-agent", { name, color, bustModel });
  } catch (err) {
    console.error(`could not create agent ${name}: ${err.message}`);
    process.exit(1);
  }
  try {
    // "wx": create exclusively - it can never replace an existing file
    fs.writeFileSync(outPath, `${r.token}\n`, { mode: 0o600, flag: "wx" });
    fs.chmodSync(outPath, 0o600);
  } catch (err) {
    console.error(`could not write the token file ${outPath} (${err.message}) - agent ${r.agent.name} (id ${r.agent.id}) exists; its token is:`);
    console.error(r.token);
    process.exit(1);
  }
  console.log(`agent ${r.agent.name} (id ${r.agent.id}) created`);
  console.log(`token written to ${outPath} (mode 0600)`);
  if (printToken) console.log(`token: ${r.token}`);
} else {
  // There is no command here to mint an observer agent: an observer watches and never
  // acts, and nothing in this world needs one through this CLI.)
  console.error(
    'usage: world-admin <open-round [n]|create-agent <name> [color] [bustModel] [--token-file <path>] [--print-token]|pay-outside <agent> <logs> --kind <kind> --for "reason" --ref <ref>>',
  );
  process.exit(2);
}
