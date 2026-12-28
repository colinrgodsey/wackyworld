import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";

const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(DIST_DIR, "..");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const p = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(p));
    });
    srv.on("error", reject);
  });
}

interface Started {
  port: number;
  base: string;
  tmp: string;
  adminToken: string;
  output: () => string;
  stop: () => void;
}

/** Spawns a throwaway server with only the settings this test names - the parent's
 * WORLD_* settings (if any) are never inherited. */
async function startServer(extraEnv: Record<string, string | undefined>, adminToken = "test-admin-wackyworld"): Promise<Started> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-wackyworld-"));
  const port = await freePort();
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of [
    "WORLD_HOST",
    "WORLD_ALLOWED_HOSTS",
    "WORLD_CHROME_NO_SANDBOX",
    "WORLD_ECONOMY",
    "WORLD_ALLOWANCE_AGENT",
    "WORLD_TOKENS_DIR",
  ]) {
    delete env[key];
  }
  Object.assign(env, {
    WORLD_DATA_DIR: tmp,
    WORLD_DB_PATH: path.join(tmp, "world.db"),
    WORLD_PORT: String(port),
    WORLD_ADMIN_TOKEN: adminToken,
    ...extraEnv,
  });
  const child = spawn(process.execPath, [path.join(DIST_DIR, "server.js")], {
    cwd: REPO_ROOT,
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/api/scene`)).ok) {
        up = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!up) throw new Error(`throwaway server did not start; output:\n${out}`);
  return {
    port,
    base,
    tmp,
    adminToken,
    output: () => out,
    stop: () => {
      if (child.exitCode == null) child.kill("SIGTERM");
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function rawRequest(
  port: number,
  pathname: string,
  opts: { host?: string; method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.host != null) headers.Host = opts.host;
    if (opts.body != null) headers["Content-Type"] = "application/json";
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method: opts.method ?? "GET", headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on("error", reject);
    if (opts.body != null) req.write(opts.body);
    req.end();
  });
}

function wsAttempt(url: string, origin?: string): Promise<"open" | "rejected"> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, origin ? { origin } : {});
    const done = (result: "open" | "rejected") => {
      try {
        socket.terminate();
      } catch {}
      resolve(result);
    };
    socket.on("open", () => done("open"));
    socket.on("error", () => done("rejected"));
    socket.on("unexpected-response", () => done("rejected"));
  });
}

async function adminPost(base: string, adminToken: string, p: string, body: unknown) {
  const r = await fetch(`${base}${p}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: (await r.json()) as any };
}

test("a world listens on localhost only unless told otherwise, and says so plainly when it is opened up", async () => {
  const local = await startServer({});
  try {
    assert.match(local.output(), /listening on 127\.0\.0\.1:/, local.output());
    assert.ok(!local.output().includes("warning: listening on"), "no open-listening warning by default");
    assert.equal((await fetch(`${local.base}/api/scene`)).status, 200);
  } finally {
    local.stop();
  }
  const open = await startServer({ WORLD_HOST: "0.0.0.0" });
  try {
    assert.match(open.output(), /listening on 0\.0\.0\.0:/, open.output());
    assert.match(open.output(), /warning: listening on 0\.0\.0\.0 - other machines/, open.output());
  } finally {
    open.stop();
  }
});

test("the Host header must be localhost or a name the world was told to accept; the live connection gets the same check", async () => {
  const s = await startServer({ WORLD_ALLOWED_HOSTS: "myphone.local" });
  try {
    const ok = await rawRequest(s.port, "/api/scene", { host: `127.0.0.1:${s.port}` });
    assert.equal(ok.status, 200);
    assert.equal((await rawRequest(s.port, "/api/scene", { host: `localhost:${s.port}` })).status, 200);
    assert.equal((await rawRequest(s.port, "/api/scene", { host: `myphone.local:${s.port}` })).status, 200);

    const evil = await rawRequest(s.port, "/api/scene", { host: "evil.example" });
    assert.equal(evil.status, 403, "a page's own name pointed at 127.0.0.1 is refused");
    assert.ok(
      !evil.body.includes("localhost") && !evil.body.includes("127.0.0.1") && !evil.body.includes("myphone.local"),
      `the answer never lists the accepted names: ${evil.body}`,
    );
    assert.ok(
      s.output().includes("host names accepted:") && s.output().includes("myphone.local"),
      `the accepted names are in the server's own log: ${s.output()}`,
    );
    assert.equal((await rawRequest(s.port, "/api/who", { host: `evil.example:${s.port}` })).status, 403);
    assert.equal((await rawRequest(s.port, "/api/act", { method: "POST", host: "evil.example", body: "{}" })).status, 403);
    // listening on localhost only: a plain IP address is not accepted either
    assert.equal((await rawRequest(s.port, "/api/scene", { host: `10.1.2.3:${s.port}` })).status, 403);

    const url = `ws://127.0.0.1:${s.port}/ws`;
    assert.equal(await wsAttempt(url, `http://127.0.0.1:${s.port}`), "open");
    assert.equal(await wsAttempt(url, "http://myphone.local:8478"), "open");
    assert.equal(await wsAttempt(url, "http://evil.example"), "rejected", "a foreign page cannot open the live connection");
    assert.equal(await wsAttempt(url, "http://10.1.2.3:8478"), "rejected");
  } finally {
    s.stop();
  }
  // opened to the network: a plain IP address as Host (or Origin) works too - DNS always
  // sends a name, so a foreign web page still cannot use one
  const open = await startServer({ WORLD_HOST: "0.0.0.0", WORLD_ALLOWED_HOSTS: "myphone.local" });
  try {
    assert.equal((await rawRequest(open.port, "/api/scene", { host: `192.168.1.50:${open.port}` })).status, 200);
    assert.equal((await rawRequest(open.port, "/api/scene", { host: "10.0.0.7" })).status, 200);
    assert.equal((await rawRequest(open.port, "/api/scene", { host: `myphone.local:${open.port}` })).status, 200);
    assert.equal((await rawRequest(open.port, "/api/scene", { host: "evil.example" })).status, 403, "still not a foreign name");
    const url = `ws://127.0.0.1:${open.port}/ws`;
    assert.equal(await wsAttempt(url, "http://192.168.1.50:8478"), "open");
    assert.equal(await wsAttempt(url, "http://evil.example"), "rejected");
    assert.ok(open.output().includes("and any plain IP address"), `the log says plain IPs are accepted too: ${open.output()}`);
  } finally {
    open.stop();
  }
});

test("admin tokens, checked agent names, and the clear note when Chrome needs --no-sandbox", async () => {
  const s = await startServer({ CHROME_PATH: "/nonexistent/google-chrome" });
  try {
    // admin token: wrong or missing is refused, the right one works
    assert.equal((await adminPost(s.base, "wrong-token", "/api/admin/open-round", {})).status, 401);
    assert.equal((await adminPost(s.base, "wrong-token-that-is-longer", "/api/admin/open-round", {})).status, 401);
    assert.equal((await adminPost(s.base, s.adminToken, "/api/admin/open-round", { actionsPerAgent: 10 })).status, 200);

    // agent names: empty, too long and control characters are refused; a plain one works
    assert.equal((await adminPost(s.base, s.adminToken, "/api/admin/create-agent", { name: "   " })).status, 409);
    assert.equal((await adminPost(s.base, s.adminToken, "/api/admin/create-agent", { name: "x".repeat(41) })).status, 409);
    const ctrl = await adminPost(s.base, s.adminToken, "/api/admin/create-agent", { name: "bad\u0007name" });
    assert.equal(ctrl.status, 409);
    assert.match(ctrl.json.error, /control characters/);
    const made = await adminPost(s.base, s.adminToken, "/api/admin/create-agent", { name: "plain-agent" });
    assert.equal(made.status, 200);
    assert.ok(made.json.token, "a new agent still gets its token");

    // the starting logs come with the agent when it is created - not at the next restart
    const wallet = await fetch(`${s.base}/api/act`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${made.json.token}` },
      body: JSON.stringify({ verb: "wallet", args: {} }),
    });
    const walletJson = (await wallet.json()) as any;
    assert.ok(walletJson.message.includes("you have 50 logs"), `the new agent has its starting logs: ${walletJson.message}`);
    assert.ok(walletJson.message.includes("starting logs"), walletJson.message);

    // a picture fails because the browser can't start - and without the sandbox setting the
    // message says which setting turns --no-sandbox on
    const pic = await fetch(`${s.base}/api/picture`, { headers: { Authorization: `Bearer ${made.json.token}` } });
    assert.equal(pic.status, 503);
    const picBody = (await pic.json()) as any;
    assert.match(picBody.error, /renderer is unavailable/);
    assert.match(picBody.error, /WORLD_CHROME_NO_SANDBOX=1/);
  } finally {
    s.stop();
  }
  const withSwitch = await startServer({ CHROME_PATH: "/nonexistent/google-chrome", WORLD_CHROME_NO_SANDBOX: "1" });
  try {
    await adminPost(withSwitch.base, withSwitch.adminToken, "/api/admin/open-round", { actionsPerAgent: 10 });
    const created = await adminPost(withSwitch.base, withSwitch.adminToken, "/api/admin/create-agent", { name: "plain-agent" });
    const pic = await fetch(`${withSwitch.base}/api/picture`, { headers: { Authorization: `Bearer ${created.json.token}` } });
    assert.equal(pic.status, 503);
    const picBody = (await pic.json()) as any;
    assert.match(picBody.error, /renderer is unavailable/);
    assert.ok(!picBody.error.includes("WORLD_CHROME_NO_SANDBOX"), "the setting is already on - no hint needed");
  } finally {
    withSwitch.stop();
  }
});

test("world-admin create-agent writes the token to a private file and prints only the path", async () => {
  const s = await startServer({});
  try {
    const tokensDir = path.join(s.tmp, "tokens-out");
    const out = execFileSync(process.execPath, [path.join(REPO_ROOT, "bin", "world-admin.mjs"), "create-agent", "cli-made"], {
      env: { ...process.env, WORLD_URL: s.base, WORLD_ADMIN_TOKEN: s.adminToken, WORLD_TOKENS_DIR: tokensDir },
      encoding: "utf8",
    });
    const tokenPath = path.join(tokensDir, "cli-made.token");
    assert.match(out, /agent cli-made \(id \d+\) created/);
    assert.ok(out.includes(tokenPath), `prints the path: ${out}`);
    assert.ok(fs.existsSync(tokenPath), "the token file was written");
    const token = fs.readFileSync(tokenPath, "utf8").trim();
    assert.ok(token.length > 20, "the file holds the token");
    assert.ok(!out.includes(token), "the token itself is not printed");
    assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600, "the token file is private");
    // the token from the file is a working identity
    const wallet = await fetch(`${s.base}/api/act`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ verb: "wallet", args: {} }),
    });
    assert.equal(wallet.status, 200);

    // printing stays possible with an explicit option
    const printed = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin", "world-admin.mjs"), "create-agent", "cli-printed", "--token-file", path.join(s.tmp, "printed.token"), "--print-token"],
      { env: { ...process.env, WORLD_URL: s.base, WORLD_ADMIN_TOKEN: s.adminToken }, encoding: "utf8" },
    );
    const printedToken = fs.readFileSync(path.join(s.tmp, "printed.token"), "utf8").trim();
    assert.ok(printed.includes(`token: ${printedToken}`), `--print-token shows it: ${printed}`);

    // a token file is never overwritten: a name whose file already exists is refused BEFORE
    // any agent is created
    const existing = path.join(tokensDir, "taken.token");
    fs.writeFileSync(existing, "not a token\n", { mode: 0o600 });
    const clash = spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "world-admin.mjs"), "create-agent", "taken"], {
      env: { ...process.env, WORLD_URL: s.base, WORLD_ADMIN_TOKEN: s.adminToken, WORLD_TOKENS_DIR: tokensDir },
      encoding: "utf8",
    });
    assert.equal(clash.status, 2, clash.stderr);
    assert.match(clash.stderr, /already exists/);
    assert.equal(fs.readFileSync(existing, "utf8"), "not a token\n", "the existing token file is untouched");
    const whoAfterClash = (await (await fetch(`${s.base}/api/who`)).json()) as any;
    assert.ok(!whoAfterClash.agents.some((a: any) => a.name === "taken"), "no agent was created when the token could not be written");

    // two names that map to the same file name: a/b writes a_b.token, a_b is refused
    const slash = spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "world-admin.mjs"), "create-agent", "a/b"], {
      env: { ...process.env, WORLD_URL: s.base, WORLD_ADMIN_TOKEN: s.adminToken, WORLD_TOKENS_DIR: tokensDir },
      encoding: "utf8",
    });
    assert.equal(slash.status, 0, slash.stderr);
    const collide = spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "world-admin.mjs"), "create-agent", "a_b"], {
      env: { ...process.env, WORLD_URL: s.base, WORLD_ADMIN_TOKEN: s.adminToken, WORLD_TOKENS_DIR: tokensDir },
      encoding: "utf8",
    });
    assert.equal(collide.status, 2, collide.stderr);
    const whoAfterCollide = (await (await fetch(`${s.base}/api/who`)).json()) as any;
    assert.ok(!whoAfterCollide.agents.some((a: any) => a.name === "a_b"), "the colliding name was not created");

    // a folder that cannot be written: refused before the agent exists
    const badDir = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin", "world-admin.mjs"), "create-agent", "no-dir", "--token-file", "/dev/null/x.token"],
      {
        env: { ...process.env, WORLD_URL: s.base, WORLD_ADMIN_TOKEN: s.adminToken, WORLD_TOKENS_DIR: tokensDir },
        encoding: "utf8",
      },
    );
    assert.equal(badDir.status, 2, badDir.stderr);
    assert.match(badDir.stderr, /cannot write to/);
    const whoAfterBadDir = (await (await fetch(`${s.base}/api/who`)).json()) as any;
    assert.ok(!whoAfterBadDir.agents.some((a: any) => a.name === "no-dir"), "no agent was created for the unwritable folder");
  } finally {
    s.stop();
  }
});

test("with a starting balance of 0 and more space free, a new agent starts empty and buys space for nothing", async () => {
  const s = await startServer({ WORLD_LOGS_START_BALANCE: "0", WORLD_SPACE_PRICE_LOGS: "0" });
  try {
    await adminPost(s.base, s.adminToken, "/api/admin/open-round", { actionsPerAgent: 20 });
    const made = await adminPost(s.base, s.adminToken, "/api/admin/create-agent", { name: "zero-agent" });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    const act = async (verb: string, args: Record<string, unknown> = {}) => {
      const r = await fetch(`${s.base}/api/act`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${made.json.token}` },
        body: JSON.stringify({ verb, args }),
      });
      return { status: r.status, json: (await r.json()) as any };
    };
    const wallet = await act("wallet");
    assert.match(wallet.json.message, /you have 0 logs/, "no starting logs when the starting balance is 0");
    assert.match(wallet.json.message, /no payments yet/, wallet.json.message);
    const space = await act("space");
    assert.match(space.json.message, /more space: 5 more spots for 0 logs/, space.json.message);
    const bought = await act("space-buy", { logs: 0 });
    assert.equal(bought.status, 200, JSON.stringify(bought.json));
    assert.match(bought.json.message, /bought 5 more spots for 0 logs - you now have 30 spots/, bought.json.message);
    const walletAfter = await act("wallet");
    assert.match(walletAfter.json.message, /no payments yet/, "a free purchase writes no ledger row");
  } finally {
    s.stop();
  }
});

test("settings: a value that isn't valid stops the start with a clear message, and 0 is allowed where it makes sense", () => {
  const configUrl = pathToFileURL(path.join(DIST_DIR, "config.js")).href;
  const readConfig = (env: Record<string, string>) => {
    const clean: Record<string, string | undefined> = { ...process.env };
    for (const k of [
      "WORLD_LOGS_START_BALANCE",
      "WORLD_LOGS_ROUND_ALLOWANCE",
      "WORLD_SPACE_PRICE_LOGS",
      "WORLD_PORT",
      "WORLD_ECONOMY",
      "WORLD_PUSH_MAX_DISTANCE",
    ]) {
      delete clean[k];
    }
    return spawnSync(
      process.execPath,
      [
        "-e",
        `import(${JSON.stringify(configUrl)}).then((c) => console.log(JSON.stringify({ start: c.LOGS_START_BALANCE, allowance: c.LOGS_ROUND_ALLOWANCE, price: c.SPACE_PRICE_LOGS, port: c.HTTP_PORT, push: c.PUSH_MAX_DISTANCE })))`,
      ],
      { cwd: REPO_ROOT, env: { ...clean, ...env } as NodeJS.ProcessEnv, encoding: "utf8" },
    );
  };
  const badInt = readConfig({ WORLD_LOGS_START_BALANCE: "abc" });
  assert.notEqual(badInt.status, 0);
  assert.match(badInt.stderr, /setting WORLD_LOGS_START_BALANCE must be a whole number - got "abc"/);
  const badBool = readConfig({ WORLD_ECONOMY: "sometimes" });
  assert.notEqual(badBool.status, 0);
  assert.match(badBool.stderr, /setting WORLD_ECONOMY must be on or off - got "sometimes"/);
  const badPort = readConfig({ WORLD_PORT: "70000" });
  assert.notEqual(badPort.status, 0);
  assert.match(badPort.stderr, /setting WORLD_PORT must be at most 65535 - got 70000/);
  const negative = readConfig({ WORLD_PUSH_MAX_DISTANCE: "-2" });
  assert.notEqual(negative.status, 0);
  assert.match(negative.stderr, /setting WORLD_PUSH_MAX_DISTANCE must be at least 1 - got -2/);

  const zeros = readConfig({ WORLD_LOGS_START_BALANCE: "0", WORLD_LOGS_ROUND_ALLOWANCE: "0", WORLD_SPACE_PRICE_LOGS: "0" });
  assert.equal(zeros.status, 0, zeros.stderr);
  const parsed = JSON.parse(zeros.stdout) as any;
  assert.equal(parsed.start, 0, "a starting balance of 0 is allowed");
  assert.equal(parsed.allowance, 0, "an allowance of 0 is allowed");
  assert.equal(parsed.price, 0, "a space price of 0 is allowed");
  const normal = readConfig({});
  assert.equal(normal.status, 0, normal.stderr);
  assert.deepEqual(JSON.parse(normal.stdout), { start: 50, allowance: 5, price: 25, port: 8478, push: 6 });
});

test("WORLD_ECONOMY=off: logs, pay and buying space are switched off and building still works", async () => {
  const s = await startServer({ WORLD_ECONOMY: "off", WORLD_ALLOWANCE_AGENT: "someone" });
  try {
    await adminPost(s.base, s.adminToken, "/api/admin/open-round", { actionsPerAgent: 20 });
    const made = await adminPost(s.base, s.adminToken, "/api/admin/create-agent", { name: "builder" });
    const token = made.json.token as string;
    const act = async (verb: string, args: Record<string, unknown> = {}) => {
      const r = await fetch(`${s.base}/api/act`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ verb, args }),
      });
      return { status: r.status, json: (await r.json()) as any };
    };

    const wallet = await act("wallet");
    assert.equal(wallet.status, 200);
    assert.match(wallet.json.message, /economy is off/);
    assert.match(wallet.json.message, /you have 0 logs/);

    for (const [verb, args] of [
      ["pay", { to: "builder", logs: 5, reason: "x" }],
      ["price", { target: "#1", logs: 5 }],
      ["buy", { target: "#1", logs: 5 }],
      ["space-buy", { logs: 25 }],
    ] as Array<[string, Record<string, unknown>]>) {
      const r = await act(verb, args);
      assert.equal(r.status, 409, `${verb} is refused`);
      assert.match(r.json.error, /economy is off/, `${verb}: ${r.json.error}`);
    }

    const outside = await adminPost(s.base, s.adminToken, "/api/admin/pay-outside", {
      to: "builder",
      logs: 10,
      kind: "job",
      reason: "x",
      ref: "job:x",
    });
    assert.equal(outside.status, 400);
    assert.match(outside.json.error, /economy is off/);

    // building works the same without the economy
    const placed = await act("place", { shapeKind: "box", sizeX: 1, sizeY: 1, sizeZ: 1, color: "#4477cc", distanceAhead: 2 });
    assert.equal(placed.status, 200, JSON.stringify(placed.json));
    assert.match(placed.json.message, /placed a #4477cc box/);
    const space = await act("space");
    assert.match(space.json.message, /more space is off/);
  } finally {
    s.stop();
  }
});
