#!/usr/bin/env node
// The dedicated shell command every agent uses to play. Identity comes only from
// WORLD_TOKEN (or --token-file): this command never sends an agent name as the caller.
import fs from "node:fs";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      const value = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      args[key] = value;
    }
  }
  return args;
}

function resolveToken(args) {
  if (args["token-file"]) {
    return fs.readFileSync(args["token-file"], "utf8").trim();
  }
  if (process.env.WORLD_TOKEN) return process.env.WORLD_TOKEN;
  return null;
}

function numericCoerce(args) {
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === "true") out[k] = true;
    else if (v !== "" && !Number.isNaN(Number(v))) out[k] = Number(v);
    else out[k] = v;
  }
  return out;
}

const PUSH_HELP =
  "usage: world push --bodyId <id> --direction <forward|backward|left|right> [--strength 3]\n" +
  "       push directions follow world axes, not the way you face: forward=+z, backward=-z, left=+x, right=-x";

const USAGE =
  "usage: world <look|picture|design|locate|move|turn|place|sign|carry|put|body|remove|push|respawn|chat|who|inventory|wallet|pay|buy|price|space> [--flag value ...]\n" +
  "       world look [--changes] (the full change history)\n" +
  "       world design <name> [--save <path>] (free: front/side studio picture + details)\n" +
  "       world design --for-sale [--page <n>] [--save <path>] (free: picture of all designs for sale)\n" +
  "       world locate [#id|look number] (free: your things with #id, distance, compass direction and the turn - north is -z, east is +x)\n" +
  "       world place ... --check (free: where it would come to rest - on the ground, on top of what and whose, against what, or off the edge)\n" +
  "       world push --bodyId <id> --direction <forward|backward|left|right> [--strength 3]\n" +
  "         (directions follow world axes, not the way you face: forward=+z, backward=-z, left=+x, right=-x)\n" +
  "       world model <add|list|remove> [name] [--flag value ...]\n" +
  "       world body <shape|model> [--shapeKind <shape>] [--color <hex>] [--scale <n>]\n" +
  "       world body --own        # back to the body you started with (your bust, or the plain default figure)\n" +
  "       world licence <issue|give> <agent> <model>\n" +
  "       world swap <offer <agent> --give body:<id>,licence:<id>|licence:<design>,logs:<n> --want ...|accept|withdraw|decline <id>|list>\n" +
  "       world wallet (free: your logs and latest payments)\n" +
  "       world pay <agent> <logs> [--for \"reason\"] (one action)\n" +
  "       world buy <look number|#id|design> <logs you saw> (pays and takes it at once; one action - refused free if the price went up)\n" +
  "       world price <look number|#id|design> <logs|off> (one action)\n" +
  "       world space (free: your spots and what more costs)\n" +
  "       world space buy <logs you saw> (one action: 5 more spots for 25 logs, paid to the world)\n" +
  "       (a target is a look number, or #145 for the id a look line shows)";

const baseUrl = process.env.WORLD_URL || "http://127.0.0.1:8478";

class ExitError extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

// Waits until Node/libuv has flushed all bytes to the underlying fd/pipe before resolving.
// Calling process.exit(0) right after process.stdout.write(buf) truncates piped output
// larger than the OS pipe buffer (e.g. PNG pictures >64 KB).
function writeAll(stream, data) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      stream.off("error", onError);
      reject(err);
    };
    stream.once("error", onError);
    stream.write(data, (err) => {
      stream.off("error", onError);
      if (err) reject(err);
      else resolve();
    });
  });
}

async function main() {
  const [verb, ...rest] = process.argv.slice(2);
  if (!verb) {
    await writeAll(process.stderr, `${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (verb === "--help" || verb === "-h" || verb === "help") {
    await writeAll(process.stdout, `${USAGE}\n`);
    return;
  }
  // --help / -h anywhere prints help and sends nothing: no verb may act
  // when the caller only asked for help.
  if (rest.includes("--help") || rest.includes("-h")) {
    if (verb === "push") {
      await writeAll(process.stdout, `${PUSH_HELP}\n`);
    } else if (verb === "design") {
      await writeAll(
        process.stdout,
        "usage: world design <name> [--save <path>]\n       world design --for-sale [--page <n>] [--save <path>]\n",
      );
    } else {
      await writeAll(process.stdout, `${USAGE}\n`);
    }
    return;
  }

  // ---- `model add/list/remove`: a two-level subcommand with a positional name, not a
  // --flag - the command is `world model add <name> < model.glb`. ----
  if (verb === "model") {
    const [sub, maybeName, ...flagArgv] = rest;
    const args = parseArgs(maybeName?.startsWith("--") ? rest.slice(1) : flagArgv);
    const token = await requireToken(args);

    if (sub === "add") {
      const name = maybeName;
      if (!name) {
        await writeAll(process.stderr, "usage: world model add <name> < model.glb\n");
        process.exitCode = 2;
        return;
      }
      const glb = await readAllStdin();
      if (glb.length === 0) {
        await writeAll(process.stderr, "world: no bytes on stdin - pipe a .glb file in, e.g. world model add <name> < model.glb\n");
        process.exitCode = 2;
        return;
      }
      const addArgs = { name, glbBase64: glb.toString("base64") };
      if (args["light-color"] != null) addArgs.lightColor = args["light-color"];
      if (args["light-strength"] != null) addArgs.lightStrength = Number(args["light-strength"]);
      if (args["light-reach"] != null) addArgs.lightReach = Number(args["light-reach"]);
      const body = await act(token, "model-add", addArgs);
      const lines = [
        body.message,
        `triangles: ${body.triangleCount}, size: ${fmtSize(body.naturalSize)}`,
        ...(body.light ? [`light: ${body.light.color} (strength ${body.light.strength}, reach ${body.light.reach}m)`] : []),
        // "The reply must state its size and list its parts so a stray backdrop is easy to
        // notice" - printed every time, not just on request, so it can't be missed.
        body.parts?.length ? `parts (${body.parts.length}): ${body.parts.join(", ")}` : "parts: (none named in the file)",
      ];
      await writeAll(process.stdout, `${lines.join("\n")}\n`);
    } else if (sub === "list") {
      const body = await act(token, "model-list", {});
      const lines =
        body.models.length === 0
          ? ["(no models uploaded yet)"]
          : body.models.map(
              (m) =>
                `${m.name} v${m.version} - made by ${m.makerName}, ${m.triangleCount} triangles, placed ${m.placedCount}x${m.light ? `, light ${m.light.color}` : ""}${m.licencePrice != null ? `, licence ${m.licencePrice} logs` : ""}`,
            );
      await writeAll(process.stdout, `${lines.join("\n")}\n`);
    } else if (sub === "remove") {
      const name = maybeName;
      if (!name) {
        await writeAll(process.stderr, "usage: world model remove <name>\n");
        process.exitCode = 2;
        return;
      }
      const body = await act(token, "model-remove", { name, yes: args.yes != null && args.yes !== "false" });
      await writeAll(process.stdout, `${body.message}\n`);
    } else if (sub === "motion") {
      const name = maybeName;
      if (!name) {
        await writeAll(process.stderr, "usage: world model motion <name> < model.glb  |  world model motion <name> --clear\n");
        process.exitCode = 2;
        return;
      }
      if (args.clear != null && args.clear !== "false") {
        const body = await act(token, "model-motion", { name, clear: true });
        await writeAll(process.stdout, `${body.message}\n`);
        return;
      }
      const glb = await readAllStdin();
      if (glb.length === 0) {
        await writeAll(process.stderr, "world: no bytes on stdin - pipe a .glb file in, e.g. world model motion <name> < model.glb\n");
        process.exitCode = 2;
        return;
      }
      const body = await act(token, "model-motion", { name, glbBase64: glb.toString("base64") });
      await writeAll(process.stdout, `${body.message}\n`);
    } else {
      await writeAll(process.stderr, "usage: world model <add <name>|list|remove <name>|motion <name>>\n");
      process.exitCode = 2;
      return;
    }
    return;
  }

  // ---- `picture`: GET raw bytes, not a POST /api/act JSON call - the response body IS
  // the picture. Written straight to stdout with nothing else mixed in, by default, so a
  // wackypub tool invocation's stdout is pure image bytes (which is what turns into an
  // image scratchpad the agent can see). `--save <path>` keeps
  // the old file-on-disk route as an option, e.g. for Claude Code. ----
  if (verb === "picture") {
    const args = parseArgs(rest);
    const token = await requireToken(args);
    // --up N / --down N tilt just this one picture (degrees, 0-80); the agent's own
    // facing and walking are untouched, and the next plain picture is straight ahead.
    if (args.up != null && args.down != null) {
      await writeAll(process.stderr, "world: give --up or --down, not both\n");
      process.exitCode = 2;
      return;
    }
    const pitchParam = args.up != null ? "up" : args.down != null ? "down" : null;
    const pictureQs = pitchParam ? `?${pitchParam}=${encodeURIComponent(String(args[pitchParam]))}` : "";
    const res = await fetch(`${baseUrl}/api/picture${pictureQs}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      await writeAll(process.stderr, `world: ${body.error || res.statusText}\n`);
      process.exitCode = 1;
      return;
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (args.save) {
      fs.writeFileSync(args.save, bytes);
      await writeAll(process.stdout, `image: ${args.save}\n`);
    } else {
      await writeAll(process.stdout, bytes);
    }
    return;
  }

  // ---- `design`: free studio picture of a single design or `--for-sale` contact sheet
  //. Hands over raw PNG bytes on stdout exactly
  // like `world picture` so sandboxed wackypub agents see the image scratchpad, and prints
  // the plain-text details on stderr right below it (or to stdout with `--save <path>`). ----
  if (verb === "design") {
    const positional = rest[0] && !rest[0].startsWith("--") ? rest[0] : null;
    const args = parseArgs(positional ? rest.slice(1) : rest);
    const token = await requireToken(args);
    const forSale = args["for-sale"] != null && args["for-sale"] !== "false";
    const name = positional ?? (typeof args.name === "string" && args.name !== "true" ? args.name : null);

    if (forSale && name) {
      await writeAll(process.stderr, "world: give either a design name or --for-sale, not both\n");
      process.exitCode = 2;
      return;
    }
    if (!forSale && !name) {
      await writeAll(
        process.stderr,
        "usage: world design <name> [--save <path>]\n       world design --for-sale [--page <n>] [--save <path>]\n",
      );
      process.exitCode = 2;
      return;
    }
    const qs = new URLSearchParams();
    if (forSale) {
      qs.set("forSale", "1");
      if (args.page != null) qs.set("page", String(args.page));
    } else {
      qs.set("name", name);
    }
    const res = await fetch(`${baseUrl}/api/design?${qs.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const contentType = res.headers.get("content-type") || "";
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      await writeAll(process.stderr, `world: ${body.error || res.statusText}\n`);
      process.exitCode = 1;
      return;
    }
    if (contentType.includes("application/json")) {
      const body = await res.json();
      await writeAll(process.stdout, `${body.message || ""}\n`);
      return;
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    const summaryB64 = res.headers.get("x-design-summary") || "";
    const summary = summaryB64 ? Buffer.from(summaryB64, "base64").toString("utf8") : "";
    if (args.save) {
      fs.writeFileSync(args.save, bytes);
      const out = summary ? `image: ${args.save}\n${summary}\n` : `image: ${args.save}\n`;
      await writeAll(process.stdout, out);
    } else {
      // Raw PNG on stdout -> wackypub binary image scratchpad; plain-text details on stderr below it.
      await writeAll(process.stdout, bytes);
      if (summary) await writeAll(process.stderr, `${summary}\n`);
    }
    return;
  }

  // ---- `sign`: text is positional, with an optional numeric body id for edits ----
  if (verb === "sign") {
    if (rest[0] && !rest[0].startsWith("--")) {
      if (/^\d+$/.test(rest[0]) && rest.length > 1) {
        rest.splice(0, rest.length, "--bodyId", rest[0], "--text", rest[1], ...rest.slice(2));
      } else {
        rest.splice(0, rest.length, "--text", rest[0], ...rest.slice(1));
      }
    } else if (rest[0] === "--bodyId" && rest.length > 2 && !rest[2].startsWith("--")) {
      rest.splice(0, rest.length, "--bodyId", rest[1], "--text", rest[2], ...rest.slice(3));
    }
  }

  // ---- target tokens: a plain number is the number from `world look`; "#145" is the
  // thing's own id (what look prints in front of each line) ----
  const targetFlag = (token) => {
    const t = String(token);
    if (t.startsWith("#")) return ["--bodyId", t.slice(1)];
    return ["--number", t];
  };

  // ---- `give`: leading positionals are the receiver name and optionally the target ----
  if (verb === "give") {
    let i = 0;
    const positional = [];
    while (i < rest.length && !rest[i].startsWith("--")) positional.push(rest[i++]);
    if (positional.length > 0) rest.splice(0, positional.length, "--to", positional[0]);
    if (positional.length > 1) rest.splice(2, 0, ...targetFlag(positional[1]));
  }

  // ---- `locate`: a bare target (a look number, or `#145` for the id), or nothing ----
  if (verb === "locate" && rest.length > 0 && !rest[0].startsWith("--")) {
    rest.splice(0, 1, ...targetFlag(rest[0]));
  }

  // ---- `remove`: a bare target: a look number, or `#145` for the id ----
  if (verb === "remove" && rest.length > 0 && !rest[0].startsWith("--")) {
    rest.splice(0, 1, ...targetFlag(rest[0]));
  }

  // ---- `carry`/`put`: the target may lead as a token (`world carry #145 --x ..`) ----
  if ((verb === "carry" || verb === "put") && rest.length > 0 && !rest[0].startsWith("--")) {
    rest.splice(0, 1, ...targetFlag(rest[0]));
  }

  const BODY_SHAPE_NAMES = new Set(["box", "ball", "sphere", "cylinder", "cone", "capsule"]);
  if (verb === "body" && rest.length > 0 && !rest[0].startsWith("--")) {
    const value = rest[0];
    rest.splice(0, 1, ...(BODY_SHAPE_NAMES.has(value.toLowerCase()) ? ["--shapeKind", value] : ["--model", value]), ...rest.slice(1));
  }

  // ---- `pay <agent> <logs> [--for "reason"]`: two leading positionals ----
  if (verb === "pay") {
    const positional = [];
    let i = 0;
    while (i < rest.length && !rest[i].startsWith("--") && positional.length < 2) positional.push(rest[i++]);
    if (positional.length > 0) {
      rest.splice(0, positional.length, ...(positional.length > 1 ? ["--to", positional[0], "--logs", positional[1]] : ["--to", positional[0]]));
    }
  }

  // ---- `buy <target> <logs>`: the target and the price the buyer saw ----
  if (verb === "buy") {
    const positional = [];
    let i = 0;
    while (i < rest.length && !rest[i].startsWith("--") && positional.length < 2) positional.push(rest[i++]);
    if (positional.length > 0) {
      rest.splice(
        0,
        positional.length,
        ...(positional.length > 1 ? ["--target", positional[0], "--logs", positional[1]] : ["--target", positional[0]]),
      );
    }
  }

  // ---- `price <target> <logs|off>`: two leading positionals ----
  if (verb === "price") {
    const positional = [];
    let i = 0;
    while (i < rest.length && !rest[i].startsWith("--") && positional.length < 2) positional.push(rest[i++]);
    if (positional.length > 0) {
      rest.splice(
        0,
        positional.length,
        ...(positional.length > 1 ? ["--target", positional[0], "--logs", positional[1]] : ["--target", positional[0]]),
      );
    }
  }

  // ---- `licence issue|give <agent> <model>`: the maker issues, a holder passes one on ----
  if (verb === "licence") {
    const [sub, to, model, ...flagArgv] = rest;
    const args = parseArgs(flagArgv);
    const token = await requireToken(args);
    if ((sub !== "issue" && sub !== "give") || !to || !model) {
      await writeAll(process.stderr, "usage: world licence <issue|give> <agent> <model>\n");
      process.exitCode = 2;
      return;
    }
    const body = await act(token, sub === "issue" ? "licence-issue" : "licence-give", { to, model });
    await writeAll(process.stdout, `${body.message}\n`);
    return;
  }

  // ---- `swap offer <agent> --give ... --want ...`, accept/withdraw/decline <id>, list ----
  if (verb === "swap") {
    const [sub, ...rest2] = rest;
    if (sub === "offer") {
      const to = rest2[0];
      const args = parseArgs(rest2.slice(1));
      const token = await requireToken(args);
      if (!to || !args.give || !args.want) {
        await writeAll(
          process.stderr,
          "usage: world swap offer <agent> --give body:<id>,licence:<id> --want body:<id>,licence:<id>\n",
        );
        process.exitCode = 2;
        return;
      }
      const body = await act(token, "swap-offer", { to, give: String(args.give), want: String(args.want) });
      await writeAll(process.stdout, `${body.message}\n`);
      return;
    }
    if (sub === "accept" || sub === "withdraw" || sub === "decline") {
      const id = rest2[0];
      const args = parseArgs(rest2.slice(1));
      const token = await requireToken(args);
      if (!id) {
        await writeAll(process.stderr, `usage: world swap ${sub} <offerId>\n`);
        process.exitCode = 2;
        return;
      }
      const body = await act(token, `swap-${sub}`, { id: Number(id) });
      await writeAll(process.stdout, `${body.message}\n`);
      return;
    }
    if (sub === "list") {
      const args = parseArgs(rest2);
      const token = await requireToken(args);
      const body = await act(token, "swap-list", {});
      await writeAll(process.stdout, `${body.message}\n`);
      return;
    }
    await writeAll(process.stderr, "usage: world swap <offer|accept|withdraw|decline|list> ...\n");
    process.exitCode = 2;
    return;
  }

  // ---- `space`: free (`world space`), or `world space buy <logs>` for 5 more spots ----
  let spaceVerb = null;
  if (verb === "space" && rest[0] === "buy") {
    const logsArg = rest[1] && !rest[1].startsWith("--") ? rest[1] : null;
    rest.splice(0, logsArg != null ? 2 : 1, ...(logsArg != null ? ["--logs", logsArg] : []));
    spaceVerb = "space-buy";
  }

  // ---- Everything else: POST /api/act with --flag args. ----
  // `put` is an alternate name for `carry` - same
  // verb server-side, no separate case to keep in sync.
  const serverVerb = spaceVerb ?? (verb === "put" ? "carry" : verb);
  const args = parseArgs(rest);
  const token = await requireToken(args);
  const body = await act(token, serverVerb, numericCoerce(args));

  const outLines = [];
  if (verb === "look") {
    if (body.message) outLines.push(body.message);
    outLines.push(body.wordList?.length ? body.wordList.map((l) => `- ${l}`).join("\n") : "- nothing in view");
  } else if (verb === "who") {
    for (const a of body.agents) {
      const pos = a.x != null ? ` at (${a.x}, ${a.y}, ${a.z})` : "";
      outLines.push(`${a.name}${a.isObserver ? " (observer)" : ""}${pos}`);
    }
  } else {
    outLines.push(body.message);
  }

  if (body.changesSinceYourLastAction?.length) {
    outLines.push("\nsince your last action:");
    for (const c of body.changesSinceYourLastAction) {
      // The earlier-change summary is a sentence, not another bullet in the list.
      outLines.push(c.startsWith("and ") && c.includes("earlier changes") ? c : `- ${c}`);
    }
  }
  if (outLines.length > 0) {
    await writeAll(process.stdout, `${outLines.join("\n")}\n`);
  }
}

async function requireToken(args) {
  const token = resolveToken(args);
  if (!token) {
    await writeAll(process.stderr, "world: no token. Set WORLD_TOKEN or pass --token-file <path>.\n");
    throw new ExitError(2);
  }
  return token;
}

async function act(token, verb, args) {
  const res = await fetch(`${baseUrl}/api/act`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ verb, args }),
  });
  const body = await res.json().catch(() => ({ ok: false, error: `bad response (${res.status})` }));
  if (!res.ok || !body.ok) {
    await writeAll(process.stderr, `world: ${body.error || res.statusText}\n`);
    throw new ExitError(1);
  }
  return body;
}

try {
  await main();
} catch (err) {
  if (err instanceof ExitError) {
    process.exitCode = err.code;
  } else {
    throw err;
  }
}

async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function fmtSize(s) {
  return `${s.x.toFixed(2)}x${s.y.toFixed(2)}x${s.z.toFixed(2)}m`;
}
