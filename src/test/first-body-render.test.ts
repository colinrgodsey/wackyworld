import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(DIST_DIR, "..");
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

test("built-in shapes render in the viewer and design studio", { timeout: 120000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-first-body-render-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const adminToken = "test-first-body-render-admin";
  const server = spawn(process.execPath, [path.join(DIST_DIR, "server.js")], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      WORLD_DATA_DIR: tmp,
      WORLD_DB_PATH: path.join(tmp, "world.db"),
      WORLD_PORT: String(port),
      WORLD_HOST: "127.0.0.1",
      WORLD_ADMIN_TOKEN: adminToken,
      CHROME_PATH: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
      WORLD_CHROME_NO_SANDBOX: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      try {
        if ((await fetch(`${base}/api/scene`)).ok) {
          up = true;
          break;
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.ok(up, "throwaway server started");
    const adminPost = async (endpoint: string, body: unknown) => {
      const response = await fetch(`${base}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify(body),
      });
      return await response.json() as any;
    };
    const created = await adminPost("/api/admin/create-agent", { name: "render-shape-agent", color: "#55aaee" });
    assert.ok(created.ok, JSON.stringify(created));
    const opened = await adminPost("/api/admin/open-round", { actionsPerAgent: 20 });
    assert.ok(opened.ok, JSON.stringify(opened));
    const act = async (verb: string, args: Record<string, unknown>) => {
      const response = await fetch(`${base}/api/act`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${created.token}` },
        body: JSON.stringify({ verb, args }),
      });
      return await response.json() as any;
    };
    assert.equal((await act("body", { shapeKind: "capsule", color: "#abcdef" })).ok, true);
    assert.equal((await act("place", { shapeKind: "cone", color: "#445566", distanceAhead: 2 })).ok, true);
    const scene = await (await fetch(`${base}/api/scene`)).json() as any;
    const agentBody = scene.bodies.find((body: any) => body.kind === "agent");
    const placed = scene.bodies.find((body: any) => body.kind === "model");
    assert.equal(agentBody.shape, "capsule");
    assert.equal(agentBody.color, "#abcdef");
    assert.equal(placed.shape, "cone");
    assert.equal(placed.color, "#445566");

    const picture = await fetch(`${base}/api/picture`, { headers: { Authorization: `Bearer ${created.token}` } });
    assert.equal(picture.status, 200);
    const pictureBytes = Buffer.from(await picture.arrayBuffer());
    assert.ok(pictureBytes.subarray(0, 8).equals(PNG_SIG), "shape-worn body renders a PNG");

    const design = await fetch(`${base}/api/design?name=cylinder`, { headers: { Authorization: `Bearer ${created.token}` } });
    assert.equal(design.status, 200);
    assert.match(design.headers.get("content-type") ?? "", /image\/png/);
    const designBytes = Buffer.from(await design.arrayBuffer());
    assert.ok(designBytes.subarray(0, 8).equals(PNG_SIG), "built-in shape preview renders a PNG");
    const summary = Buffer.from(design.headers.get("x-design-summary") ?? "", "base64").toString("utf8");
    assert.match(summary, /design: cylinder \(built-in\)/);
    assert.match(summary, /licence price: built-in \(no licence needed\)/);

    const browser = await puppeteer.launch({
      executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
      headless: true,
      args: [
        "--no-sandbox",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-unsafe-swiftshader",
      ],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (e: any) => pageErrors.push(String(e)));
      page.on("console", (msg) => {
        if (msg.type() === "error") pageErrors.push(msg.text());
      });
      // render.html keeps drawing too, so wait for the page itself and then for the render
      // to finish, with time to spare on a slow machine.
      await page.goto(`${base}/render.html?w=320&h=200`, { waitUntil: "domcontentloaded", timeout: 60000 });
      try {
        await page.waitForFunction("window.__rendered === true", { timeout: 60000 });
      } catch (error) {
        const state = await page.evaluate(() => ({
          rendered: (window as any).__rendered === true,
          viewer: (window as any).__worldViewer?.getState?.() ?? null,
        })).catch(() => null);
        throw new Error(`render did not finish within 60000ms. Page errors: ${pageErrors.join(" | ") || "none"}. Page state: ${JSON.stringify(state)}. Original error: ${String(error)}`);
      }
      const result = (await page.evaluate(`(async () => {
        const THREE = await import("three");
        const { buildScene } = await import("/scene.js");
        const data = await (await fetch("/api/scene")).json();
        const template = data.bodies.find((body) => body.kind === "model");
        const placedBall = { ...template, id: 900001, kind: "model", agentId: null, shape: "ball", modelGlbUrl: "/uploaded-models/builtin/ball.glb" };
        const legacySphere = { ...template, id: 900002, kind: "sphere", agentId: null, shape: null, builtIn: false, modelGlbUrl: null, model_version_id: null };
        const { bodyIdToObject } = await buildScene(
          { ...data, bodies: [...data.bodies, placedBall, legacySphere] },
          { focusPos: new THREE.Vector3(0, 1, 0) },
        );
        const darkEyes = (object) => object.children.filter((child) => child.material?.color?.getHexString?.() === "20242a").length;
        const agentEntry = [...bodyIdToObject.entries()].find(([id]) => data.bodies.find((body) => body.id === id)?.kind === "agent");
        const placedEntry = bodyIdToObject.get(template.id);
        const legacy = bodyIdToObject.get(900002);
        return {
          agentEyes: darkEyes(agentEntry[1]),
          placedEyes: darkEyes(placedEntry),
          placedBallEyes: darkEyes(bodyIdToObject.get(900001)),
          legacyWidth: legacy.geometry.parameters.widthSegments,
          legacyHeight: legacy.geometry.parameters.heightSegments,
          legacyRoughness: legacy.material.roughness,
        };
      })()`)) as any;
      assert.equal(result.agentEyes, 2);
      assert.equal(result.placedEyes, 0);
      assert.equal(result.placedBallEyes, 0);
      assert.equal(result.legacyWidth, 16);
      assert.equal(result.legacyHeight, 12);
      assert.equal(result.legacyRoughness, 0.55);
    } finally {
      await browser.close();
    }
  } finally {
    server.kill("SIGTERM");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
