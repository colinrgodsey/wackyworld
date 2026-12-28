const byName = new Map();
const fallbackPalette = ["#7fb3ff", "#ff9f7f", "#8fd18f", "#d69cff", "#ffd166", "#6fd6d6", "#f28bb2", "#b0b0ff"];
function hashName(name) {
  let h = 0;
  for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
}

function parseHex(color) {
  if (typeof color !== "string") return null;
  let hex = color.trim();
  if (/^#[0-9a-f]{3}$/i.test(hex)) hex = `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return null;
  return { r: parseInt(hex.slice(1, 3), 16), g: parseInt(hex.slice(3, 5), 16), b: parseInt(hex.slice(5, 7), 16) };
}

function rgbToHsl({ r, g, b }) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0, s = 0;
  if (d) {
    s = d / (1 - Math.abs(2 * l - 1));
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  return { h, s, l };
}

function hueToRgb(p, q, t) {
  if (t < 0) t += 1;
  if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
  return p;
}

function hslToHex({ h, s, l }) {
  let r, g, b;
  if (s === 0) r = g = b = l;
  else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hueToRgb(p, q, h + 1 / 3);
    g = hueToRgb(p, q, h);
    b = hueToRgb(p, q, h - 1 / 3);
  }
  return `#${[r, g, b].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}`;
}

function readableColor(color, name) {
  const rgb = parseHex(color);
  if (!rgb) return fallbackPalette[hashName(name) % fallbackPalette.length];
  const hsl = rgbToHsl(rgb);
  hsl.l = Math.max(hsl.l, 0.62);
  return hslToHex(hsl);
}

export function registerAgentColors(agents) {
  const list = agents instanceof Map ? [...agents.values()] : agents ?? [];
  for (const a of list) if (a?.name) byName.set(a.name, a.color ?? null);
}

export function agentColor(name, color) {
  return readableColor(color ?? byName.get(name), name);
}

export async function loadAgentMeta() {
  const res = await fetch("/api/replay/meta");
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "agent meta request failed");
  registerAgentColors(data.agents ?? []);
  return data;
}