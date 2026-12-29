import { test } from "node:test";
import assert from "node:assert/strict";
import {
  terrainHeightAt,
  isOnIsland,
  nearestNamedPlace,
  islandRadiusAt,
  flatAreaFraction,
  buildHeightGrid,
  terrainProps,
  MEADOW_RADIUS,
} from "../terrain.js";
import { ISLAND_RADIUS } from "../config.js";

test("the meadow is exactly flat (height 0) everywhere inside MEADOW_RADIUS", () => {
  for (let i = 0; i < 40; i++) {
    const theta = (i / 40) * Math.PI * 2;
    const r = (i % 5) * (MEADOW_RADIUS / 5);
    assert.equal(terrainHeightAt(Math.cos(theta) * r, Math.sin(theta) * r), 0);
  }
  assert.equal(terrainHeightAt(0, 0), 0);
  assert.equal(terrainHeightAt(MEADOW_RADIUS, 0), 0);
});

test("the meadow covers at least half of the island's top-down area", () => {
  const share = (MEADOW_RADIUS * MEADOW_RADIUS) / (ISLAND_RADIUS * ISLAND_RADIUS);
  assert.ok(share >= 0.5, `meadow area share was only ${share}`);
});

test("the hill rises above the meadow, the pond dips below it, both within the rim band", () => {
  const hillHeight = terrainHeightAt(Math.cos((35 * Math.PI) / 180) * 55, Math.sin((35 * Math.PI) / 180) * 55);
  assert.ok(hillHeight > 2, `expected a real hill, got height ${hillHeight}`);
  const pondHeight = terrainHeightAt(Math.cos((125 * Math.PI) / 180) * 52, Math.sin((125 * Math.PI) / 180) * 52);
  assert.ok(pondHeight < -0.5, `expected a real pond basin, got height ${pondHeight}`);
});

test("nearestNamedPlace: the meadow inside MEADOW_RADIUS, the right zone name just past it", () => {
  assert.equal(nearestNamedPlace(0, 0), "the meadow");
  assert.equal(nearestNamedPlace(Math.cos((35 * Math.PI) / 180) * 55, Math.sin((35 * Math.PI) / 180) * 55), "the hill");
  assert.equal(nearestNamedPlace(Math.cos((125 * Math.PI) / 180) * 52, Math.sin((125 * Math.PI) / 180) * 52), "the pond");
  assert.equal(nearestNamedPlace(Math.cos((170 * Math.PI) / 180) * 52, Math.sin((170 * Math.PI) / 180) * 52), "the beach");
  assert.equal(nearestNamedPlace(Math.cos((235 * Math.PI) / 180) * 50, Math.sin((235 * Math.PI) / 180) * 50), "the trees");
  assert.equal(nearestNamedPlace(Math.cos((320 * Math.PI) / 180) * 50, Math.sin((320 * Math.PI) / 180) * 50), "the cliff");
});

test("isOnIsland matches islandRadiusAt: just inside is on, just past is off, at every angle sampled", () => {
  for (let deg = 0; deg < 360; deg += 15) {
    const theta = (deg * Math.PI) / 180;
    const r = islandRadiusAt(theta);
    assert.ok(isOnIsland(Math.cos(theta) * (r - 0.1), Math.sin(theta) * (r - 0.1)), `deg=${deg} should be on-island just inside its edge`);
    assert.ok(!isOnIsland(Math.cos(theta) * (r + 0.6), Math.sin(theta) * (r + 0.6)), `deg=${deg} should be off-island just past its edge`);
  }
});

test("the cliff sector's edge is genuinely rougher (more variable) than the rest of the rim", () => {
  const sample = (center: number, spread: number) => {
    const heights: number[] = [];
    for (let d = -spread; d <= spread; d += 2) heights.push(islandRadiusAt(((center + d) * Math.PI) / 180));
    const mean = heights.reduce((a, b) => a + b, 0) / heights.length;
    return Math.sqrt(heights.reduce((a, b) => a + (b - mean) ** 2, 0) / heights.length); // stddev
  };
  const cliffRoughness = sample(320, 30);
  const beachRoughness = sample(170, 30);
  assert.ok(cliffRoughness > beachRoughness * 2, `cliff (${cliffRoughness}) should be much rougher than the beach (${beachRoughness})`);
});

test("crossing the island edge drops fast enough that FALL_RESPAWN_Y (-5) is reached well within a meter", () => {
  const theta = 0;
  const edge = islandRadiusAt(theta);
  const justPast = terrainHeightAt(Math.cos(theta) * (edge + 1), Math.sin(theta) * (edge + 1));
  assert.ok(justPast < -5, `expected well below -5 one meter past the edge, got ${justPast}`);
});

test("flatAreaFraction reports at least half the island as flat, and stays a stable, sane number", () => {
  const { flatFraction } = flatAreaFraction();
  assert.ok(flatFraction >= 0.5, `expected at least half the island flat, got ${flatFraction}`);
  assert.ok(flatFraction < 1, "the hill/pond/cliff should keep this under 100%, or the landscape isn't doing anything");
});

test("buildHeightGrid is cached - repeated calls return the exact same array instance", () => {
  const a = buildHeightGrid();
  const b = buildHeightGrid();
  assert.equal(a.heights, b.heights);
});

test("terrainProps places every prop on the island, inside the rim band (never in the meadow)", () => {
  const props = terrainProps();
  assert.ok(props.length > 0);
  for (const p of props) {
    const r = Math.hypot(p.x, p.z);
    assert.ok(r > MEADOW_RADIUS, `prop at r=${r} should be outside the meadow`);
    assert.ok(isOnIsland(p.x, p.z), `prop at (${p.x}, ${p.z}) should be on the island`);
  }
});
