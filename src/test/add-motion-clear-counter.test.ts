import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WORLD_DB_PATH = ":memory:";
process.env.WORLD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wackyworld-clear-counter-"));
const ws = await import("../world-state.js");

test("opening a round bumps the picture-clear counter, so a late picture from before it is discarded", () => {
  const before = ws.lookImageClearCountValue();
  ws.openRound(10);
  assert.equal(ws.lookImageClearCountValue(), before + 1, "openRound clears cached pictures, counted");
  ws.clearLastLookImages();
  assert.equal(ws.lookImageClearCountValue(), before + 2, "every clearing is counted");
});
