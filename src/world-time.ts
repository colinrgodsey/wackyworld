// server-authoritative world time.
// World time is a fraction of a day in [0, 1):
//   0.00 = night (midnight, moonlit sky)
//   0.25 = morning (dawn / golden sunrise)
//   0.50 = daytime (midday / bright sun - exact legacy look)
//   0.75 = evening (dusk / golden sunset)
//
// It advances once per round by 1 / ROUNDS_PER_DAY (default 4 rounds per day), so every
// agent in a round shares the same sky, and every recorded step stores its own world_time
// so replay reproduces that exact sky. Steps recorded before day/night existed have
// world_time = NULL and replay as daytime (0.5).
import { ROUNDS_PER_DAY } from "./config.js";

export type TimeOfDay = "morning" | "daytime" | "evening" | "night";

export const DAYTIME_WORLD_TIME = 0.5;

const NAMED_TIMES: Record<string, number> = {
  night: 0.0,
  midnight: 0.0,
  morning: 0.25,
  dawn: 0.25,
  daytime: 0.5,
  day: 0.5,
  noon: 0.5,
  midday: 0.5,
  evening: 0.75,
  dusk: 0.75,
};

/** Wraps any finite day fraction into [0, 1) and rounds away float drift. */
export function normalizeWorldTime(t: number): number {
  if (!Number.isFinite(t)) return DAYTIME_WORLD_TIME;
  const wrapped = ((t % 1) + 1) % 1;
  const rounded = Math.round(wrapped * 10000) / 10000;
  return rounded >= 1 ? 0 : rounded;
}

/** Human-readable phase bucket for `look`, the HUD, and replay readouts. */
export function timeOfDayLabel(worldTime: number): TimeOfDay {
  const t = normalizeWorldTime(worldTime);
  if (t >= 0.15 && t < 0.35) return "morning";
  if (t >= 0.35 && t < 0.65) return "daytime";
  if (t >= 0.65 && t < 0.85) return "evening";
  return "night";
}

/** Computes the world_time for a newly opened round.
 * - First round in a brand-new world starts at daytime (0.5).
 * - Each subsequent round advances by 1 / roundsPerDay from the previous round's
 *   world_time (treating a legacy NULL world_time as daytime 0.5, so the very first
 *   day/night round after upgrading an existing daytime world opens at evening 0.75). */
export function nextRoundWorldTime(
  prevWorldTime: number | null,
  hasPreviousRound: boolean,
  roundsPerDay = ROUNDS_PER_DAY,
): number {
  if (!hasPreviousRound) return DAYTIME_WORLD_TIME;
  const base = prevWorldTime != null && Number.isFinite(prevWorldTime) ? prevWorldTime : DAYTIME_WORLD_TIME;
  const step = roundsPerDay > 0 ? 1 / roundsPerDay : 0.25;
  return normalizeWorldTime(base + step);
}

/** Parses an optional admin/CLI world time override (name like "night" or number 0..1). */
export function parseWorldTime(input: unknown): number | null {
  if (input == null || input === "") return null;
  if (typeof input === "number") return Number.isFinite(input) ? normalizeWorldTime(input) : null;
  if (typeof input === "string") {
    const trimmed = input.trim().toLowerCase();
    if (!trimmed) return null;
    if (Object.prototype.hasOwnProperty.call(NAMED_TIMES, trimmed)) {
      return NAMED_TIMES[trimmed];
    }
    const n = Number(trimmed);
    if (Number.isFinite(n)) return normalizeWorldTime(n);
  }
  return null;
}
