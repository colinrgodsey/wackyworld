// Validates and inspects an uploaded GLB (binary glTF) without ever executing or
// fully decoding it: only plain content is accepted - meshes, colors, and
// embedded textures (<=1024px) - and nothing is trusted to be well-formed. A bad file
// is refused with a reason and nothing is written anywhere (see models.ts: validation
// runs entirely in memory before any DB row or file write happens).
//
// Deliberately NOT using three.js's GLTFLoader here: it expects a browser-ish
// environment (Image elements, Blob/createObjectURL) to decode textures, which is the
// wrong tool for "reject anything unexpected" - a hand-rolled reader that only looks at
// the glTF JSON's structure and raw accessor/image bytes is both simpler and the more
// trustworthy place to enforce a strict allowlist of what counts as acceptable content.

import {
  MODEL_MAX_NODES,
  MODEL_MAX_MESHES,
  MODEL_MAX_ACCESSORS,
  MODEL_MAX_BUFFER_VIEWS,
  MODEL_MAX_PRIMITIVES,
} from "./config.js";

export class ModelValidationError extends Error {}

export interface ValidatedModel {
  triangleCount: number;
  naturalSize: { x: number; y: number; z: number };
  // Every named node in the file, in upload order - so a reply that lists them makes a
  // stray backdrop/floor/rig easy to notice at a glance, the same way checking an export
  // by hand (scripts/blender_export_glb.py's own EXPORT_KEPT/EXPORT_EXCLUDED lines)
  // catches a wide backdrop mesh. Falls back to mesh names for a file whose nodes happen
  // to be unnamed, so "no parts at all" only ever means a truly nameless file.
  parts: string[];
}

const GLB_MAGIC = 0x46546c67; // "glTF" little-endian
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

function readGlbChunks(buf: Buffer): { json: unknown; bin: Buffer | null } {
  if (buf.length < 12) throw new ModelValidationError("not a glb file (too short)");
  if (buf.readUInt32LE(0) !== GLB_MAGIC) throw new ModelValidationError("not a glb file (bad magic)");
  const totalLength = buf.readUInt32LE(8);
  if (totalLength !== buf.length) throw new ModelValidationError("glb length header doesn't match the file");

  let offset = 12;
  let json: unknown = null;
  let bin: Buffer | null = null;
  while (offset + 8 <= buf.length) {
    const chunkLength = buf.readUInt32LE(offset);
    const chunkType = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLength;
    if (dataEnd > buf.length) throw new ModelValidationError("glb chunk runs past the end of the file");
    const data = buf.subarray(dataStart, dataEnd);
    if (chunkType === CHUNK_JSON) {
      try {
        json = JSON.parse(data.toString("utf8"));
      } catch {
        throw new ModelValidationError("glb JSON chunk is not valid JSON");
      }
    } else if (chunkType === CHUNK_BIN) {
      bin = Buffer.from(data);
    }
    offset = dataEnd;
  }
  if (json == null) throw new ModelValidationError("glb has no JSON chunk");
  return { json, bin };
}

// PNG: 8-byte signature, then an IHDR chunk whose first 8 bytes (after the 4-byte
// length + "IHDR" type) are width, height as big-endian uint32.
function pngSize(buf: Buffer): { width: number; height: number } | null {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(sig)) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// JPEG: scan markers for a Start-Of-Frame (SOF0/1/2 - the only ones a Blender/glTF
// exporter would ever produce) and read its height/width fields.
function jpegSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = buf[offset + 1];
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2;
      continue;
    }
    const segmentLength = buf.readUInt16BE(offset + 2);
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (offset + 9 > buf.length) return null;
      return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
    }
    offset += 2 + segmentLength;
  }
  return null;
}

interface GltfAccessor {
  count: number;
  min?: number[];
  max?: number[];
}
interface GltfPrimitive {
  attributes: Record<string, number>;
  indices?: number;
  mode?: number;
}
interface GltfMesh {
  name?: string;
  primitives: GltfPrimitive[];
}
interface GltfImage {
  uri?: string;
  bufferView?: number;
  mimeType?: string;
}
interface GltfBuffer {
  uri?: string;
  byteLength: number;
}
interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
}
interface GltfDoc {
  extensionsUsed?: string[];
  extensionsRequired?: string[];
  extensions?: Record<string, unknown>;
  cameras?: unknown[];
  animations?: unknown[];
  skins?: unknown[];
  accessors?: GltfAccessor[];
  meshes?: GltfMesh[];
  images?: GltfImage[];
  buffers?: GltfBuffer[];
  bufferViews?: GltfBufferView[];
  nodes?: Array<{ name?: string; extensions?: Record<string, unknown> }>;
}

const TRIANGLES_MODE = 4; // glTF primitive.mode default and the only mode this world accepts

/** Validates an uploaded .glb buffer against the limits and content allowlist below.
 * Throws ModelValidationError with a human-readable reason on any violation. Returns
 * the triangle count and natural (unscaled) bounding box size on success. */
export function validateGlb(buf: Buffer, maxBytes: number, maxTriangles: number, maxTexturePx: number): ValidatedModel {
  if (buf.length === 0) throw new ModelValidationError("empty file");
  if (buf.length > maxBytes) {
    throw new ModelValidationError(`file is ${buf.length} bytes, over the ${maxBytes}-byte limit`);
  }

  const { json, bin } = readGlbChunks(buf);
  const doc = json as GltfDoc;

  if (doc.extensionsUsed?.length || doc.extensionsRequired?.length || (doc.extensions && Object.keys(doc.extensions).length)) {
    throw new ModelValidationError("glTF extensions aren't accepted - only plain meshes, colors and embedded textures");
  }
  if (doc.cameras?.length) throw new ModelValidationError("no cameras allowed in an uploaded model");
  if (doc.animations?.length) throw new ModelValidationError("no animations allowed in an uploaded model");
  if (doc.skins?.length) throw new ModelValidationError("no skins/rigs allowed in an uploaded model");
  if (doc.nodes?.some((n) => n.extensions && Object.keys(n.extensions).length)) {
    throw new ModelValidationError("no node extensions allowed (this is how lights and similar features attach)");
  }

  // Structure caps, sized well above real designs: a small file full of thousands of
  // trivial nodes, meshes or accessors is refused rather than walked by three.js and the
  // render page.
  const overCap = (what: string, count: number, max: number) => {
    if (count > max) throw new ModelValidationError(`too many ${what} in this model: ${count} (limit ${max})`);
  };
  overCap("nodes", doc.nodes?.length ?? 0, MODEL_MAX_NODES);
  overCap("meshes", doc.meshes?.length ?? 0, MODEL_MAX_MESHES);
  overCap("accessors", doc.accessors?.length ?? 0, MODEL_MAX_ACCESSORS);
  overCap("buffer views", doc.bufferViews?.length ?? 0, MODEL_MAX_BUFFER_VIEWS);
  const primitiveCount = (doc.meshes ?? []).reduce((n, m) => n + (m.primitives?.length ?? 0), 0);
  overCap("mesh primitives", primitiveCount, MODEL_MAX_PRIMITIVES);

  const buffers = doc.buffers ?? [];
  for (const b of buffers) {
    if (b.uri != null) throw new ModelValidationError("no links to outside files allowed - buffers must be embedded in the glb");
  }
  if (buffers.length > 1 || (buffers.length === 1 && !bin)) {
    throw new ModelValidationError("expected exactly one embedded binary chunk");
  }

  const images = doc.images ?? [];
  for (const img of images) {
    if (img.uri != null) throw new ModelValidationError("no links to outside files allowed - images must be embedded in the glb");
    if (img.bufferView == null) throw new ModelValidationError("an image has neither a bufferView nor a uri");
    if (img.mimeType !== "image/png" && img.mimeType !== "image/jpeg") {
      throw new ModelValidationError(`unsupported image type: ${img.mimeType ?? "unknown"}`);
    }
  }

  const bufferViews = doc.bufferViews ?? [];
  if (!bin && bufferViews.length > 0) {
    throw new ModelValidationError("glb references buffer views but has no binary chunk");
  }
  for (const img of images) {
    const view = bufferViews[img.bufferView!];
    if (!view) throw new ModelValidationError("an image references a bufferView that doesn't exist");
    const start = view.byteOffset ?? 0;
    const data = bin!.subarray(start, start + view.byteLength);
    const size = img.mimeType === "image/png" ? pngSize(data) : jpegSize(data);
    if (!size) throw new ModelValidationError("could not read an embedded texture's dimensions - possibly corrupt");
    if (size.width > maxTexturePx || size.height > maxTexturePx) {
      throw new ModelValidationError(
        `an embedded texture is ${size.width}x${size.height}px, over the ${maxTexturePx}px limit`,
      );
    }
  }

  const accessors = doc.accessors ?? [];
  const meshes = doc.meshes ?? [];
  if (meshes.length === 0) throw new ModelValidationError("no meshes in this model");

  let triangleCount = 0;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const mesh of meshes) {
    for (const prim of mesh.primitives) {
      if (prim.mode != null && prim.mode !== TRIANGLES_MODE) {
        throw new ModelValidationError("only triangle meshes are accepted (no points/lines/strips/fans)");
      }
      const posIdx = prim.attributes.POSITION;
      const posAccessor = posIdx != null ? accessors[posIdx] : undefined;
      if (!posAccessor) throw new ModelValidationError("a mesh primitive has no POSITION attribute");

      if (prim.indices != null) {
        const idxAccessor = accessors[prim.indices];
        if (!idxAccessor) throw new ModelValidationError("a mesh primitive's indices accessor doesn't exist");
        triangleCount += idxAccessor.count / 3;
      } else {
        triangleCount += posAccessor.count / 3;
      }

      if (posAccessor.min && posAccessor.max) {
        for (let i = 0; i < 3; i++) {
          min[i] = Math.min(min[i], posAccessor.min[i]);
          max[i] = Math.max(max[i], posAccessor.max[i]);
        }
      }
    }
  }
  if (!Number.isInteger(triangleCount)) {
    throw new ModelValidationError("a mesh primitive's vertex/index count isn't a whole number of triangles");
  }
  if (triangleCount > maxTriangles) {
    throw new ModelValidationError(`${triangleCount} triangles, over the ${maxTriangles}-triangle limit`);
  }
  if (!min.every(Number.isFinite)) {
    throw new ModelValidationError("could not determine the model's bounding box (accessors missing min/max)");
  }

  const nodeNames = (doc.nodes ?? []).map((n) => n.name).filter((n): n is string => !!n);
  const meshNames = meshes.map((m) => m.name).filter((n): n is string => !!n);
  const parts = nodeNames.length > 0 ? nodeNames : meshNames;

  return {
    triangleCount,
    naturalSize: { x: max[0] - min[0], y: max[1] - min[1], z: max[2] - min[2] },
    parts,
  };
}
/** Strips every `extras.motion` from nodes and meshes - the ONLY difference a
 * `world model motion` upload may make.
 * Everything else in the GLB JSON (parts, names, shapes, positions, colours,
 * materials, pictures, light) must be identical to the version it belongs to. */
export function stripMotionExtras(json: unknown): unknown {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (k === "extras" && val && typeof val === "object" && "motion" in (val as Record<string, unknown>)) {
          const rest = { ...(val as Record<string, unknown>) };
          delete rest.motion;
          if (Object.keys(rest).length) out[k] = walk(rest);
        } else {
          out[k] = walk(val);
        }
      }
      return out;
    }
    return v;
  };
  return walk(json);
}

/** The motion declarations of a GLB, keyed by node and mesh name. */
export function motionDeclarations(buf: Buffer): Array<{ where: string; motion: unknown }> {
  const { json } = readGlbChunks(buf);
  const doc = json as GltfDoc;
  const out: Array<{ where: string; motion: unknown }> = [];
  for (const node of doc.nodes ?? []) {
    const motion = (node as { extras?: Record<string, unknown> }).extras?.motion;
    if (motion != null) out.push({ where: node.name ?? "(unnamed node)", motion });
  }
  for (const mesh of doc.meshes ?? []) {
    const motion = (mesh as { extras?: Record<string, unknown> }).extras?.motion;
    if (motion != null) out.push({ where: `mesh ${mesh.name ?? "(unnamed mesh)"}`, motion });
  }
  return out;
}

/** Reads just the JSON chunk of a GLB, for the motion-equality check. */
export function glbJson(buf: Buffer): unknown {
  return readGlbChunks(buf).json;
}
/** Canonical fingerprint of a GLB apart from `extras.motion`: the JSON with
 * motion removed, keys in one fixed (sorted) order, plus the BIN chunk bytes
 * exactly as stored - so vertices, indices, colours and textures are all
 * compared, not just the description. */
export function glbFingerprint(buf: Buffer): string {
  const { json, bin } = readGlbChunks(buf);
  const sortKeys = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  const canon = JSON.stringify(sortKeys(stripMotionExtras(json)));
  return `${canon}\nBIN:${bin ? bin.toString("base64") : ""}`;
}

/** Human-readable first difference between two GLBs, for a refusal that says
 * what changed: which part, and whether it is its shape, place, colour, picture
 * or name. Every section is resolved back to the named part that uses it: nodes
 * by their own name, meshes and accessors by the node using them, materials and
 * pictures by the mesh using them, and BIN differences by the attribute whose
 * byte range first differs. */
export function describeGlbDifference(oldBuf: Buffer, newBuf: Buffer): string {
  const a = readGlbChunks(oldBuf).json as Record<string, unknown>;
  const b = readGlbChunks(newBuf).json as Record<string, unknown>;
  const strip = (doc: Record<string, unknown>) => stripMotionExtras(doc) as Record<string, unknown>;
  const da = strip(a);
  const db = strip(b);
  const nodes = (da.nodes as Array<Record<string, unknown>> | undefined) ?? [];
  const meshes = (da.meshes as Array<Record<string, unknown>> | undefined) ?? [];
  const partForNode = (i: number): string => String(nodes[i]?.name ?? "unnamed part");
  const partForMesh = (i: number): string => {
    const ni = nodes.findIndex((n) => n.mesh === i);
    if (ni >= 0) return partForNode(ni);
    return String(meshes[i]?.name ?? "unnamed part");
  };
  const partForAccessor = (i: number): string => {
    for (let mi = 0; mi < meshes.length; mi++) {
      const prims = (meshes[mi].primitives as Array<Record<string, unknown>> | undefined) ?? [];
      for (const prim of prims) {
        const attrs = prim.attributes as Record<string, unknown> | undefined;
        if (attrs && Object.values(attrs).includes(i)) return partForMesh(mi);
        if (prim.indices === i) return partForMesh(mi);
      }
    }
    return "unnamed part";
  };
  const partForMaterial = (i: number): string => {
    for (let mi = 0; mi < meshes.length; mi++) {
      const prims = (meshes[mi].primitives as Array<Record<string, unknown>> | undefined) ?? [];
      if (prims.some((prim) => prim.material === i)) return partForMesh(mi);
    }
    return "unnamed part";
  };
  const diffPath = (x: unknown, y: unknown, path: string): string | null => {
    if (JSON.stringify(x) === JSON.stringify(y)) return null;
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) return `${path}: ${x.length} entries vs ${y.length} entries`;
      for (let i = 0; i < x.length; i++) {
        const d = diffPath(x[i], y[i], `${path}[${i}]`);
        if (d) return d;
      }
      return null;
    }
    if (x && y && typeof x === "object" && typeof y === "object") {
      for (const k of Object.keys(x)) {
        if (!(k in y)) return `${path}.${k}: present in the old file only`;
        const d = diffPath((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], `${path}.${k}`);
        if (d) return d;
      }
      for (const k of Object.keys(y)) if (!(k in x)) return `${path}.${k}: present in the new file only`;
      return null;
    }
    return `${path}: ${JSON.stringify(x)} vs ${JSON.stringify(y)}`;
  };
  const path = diffPath(da, db, "glTF");
  if (path) {
    let m: RegExpMatchArray | null;
    if ((m = path.match(/^glTF\.nodes\[(\d+)\]/))) {
      const tail = path.slice(m[0].length);
      const what = tail.startsWith(".name")
        ? "its name changed"
        : tail.startsWith(".translation") || tail.startsWith(".rotation") || tail.startsWith(".scale")
          ? "its place changed"
          : tail.startsWith(".mesh")
            ? "its mesh changed"
            : "it changed";
      return `the part "${partForNode(Number(m[1]))}" (${what})`;
    }
    if ((m = path.match(/^glTF\.meshes\[(\d+)\]/))) {
      const tail = path.slice(m[0].length);
      const what = tail.startsWith(".name") ? "its name changed" : tail.startsWith(".primitives") ? "its shape changed" : "it changed";
      return `the part "${partForMesh(Number(m[1]))}" (${what})`;
    }
    if ((m = path.match(/^glTF\.accessors\[(\d+)\]/))) {
      const tail = path.slice(m[0].length);
      const what = "its shape changed";
      return `the part "${partForAccessor(Number(m[1]))}" (${what})`;
    }
    if ((m = path.match(/^glTF\.materials\[(\d+)\]/))) {
      return `the part "${partForMaterial(Number(m[1]))}" (its colour changed)`;
    }
    if ((m = path.match(/^glTF\.(images|textures|bufferViews|samplers)\[/))) {
      return `the picture of the part "${partForMesh(0)}" changed`;
    }
    if ((m = path.match(/^glTF\.nodes\$/))) return "the parts changed";
    if (/^glTF\.scenes|^glTF\.scene\b|^glTF\.asset/.test(path)) return "the scene or file header changed";
    return `the file differs (${path})`;
  }
  const aBin = readGlbChunks(oldBuf).bin ?? Buffer.alloc(0);
  const bBin = readGlbChunks(newBuf).bin ?? Buffer.alloc(0);
  if (!aBin.equals(bBin)) {
    // Name the attribute whose byte range first differs, if it can be found.
    const views = (da.bufferViews as Array<Record<string, unknown>> | undefined) ?? [];
    const accessors = (da.accessors as Array<Record<string, unknown>> | undefined) ?? [];
    for (let vi = 0; vi < views.length; vi++) {
      const start = Number(views[vi].byteOffset ?? 0);
      const end = start + Number(views[vi].byteLength ?? 0);
      if (end <= Math.min(aBin.length, bBin.length) && aBin.subarray(start, end).equals(bBin.subarray(start, end))) continue;
      const ai = accessors.findIndex((acc) => acc.bufferView === vi);
      if (ai >= 0) return `the part "${partForAccessor(ai)}" (its shape in the binary data changed)`;
      return `the binary data of the part "${partForMesh(0)}" changed`;
    }
    return "the binary data differs";
  }
  return "the file differs";
}
/** The one motion rule, in one place: web/motion.js's parseMotionSpec and
 * maxMotionFrequencyHz. The server imports the viewer's own rule (the same
 * file the browser runs), so upload validation and viewer animation can
 * never diverge. The module is pure JavaScript with no DOM access at
 * import time, so it loads safely from Node. */
const motionModule = await import(new URL("../web/motion.js", import.meta.url).href) as {
  parseMotionSpec: (raw: unknown) => Record<string, unknown> | null;
  maxMotionFrequencyHz: (spec: Record<string, unknown>) => number;
  MOTION_LIMITS: { spin: { maxSpeed: number }; bob: { maxAmount: number; maxSpeed: number }; sway: { maxAmount: number; maxSpeed: number }; shimmer: { maxSpeed: number }; flicker: { maxAmount: number; maxSpeed: number } };
  MAX_FLASH_HZ: number;
};
export const MOTION_LIMITS = motionModule.MOTION_LIMITS;
export const MAX_FLASH_HZ = motionModule.MAX_FLASH_HZ;

export function validateMotionSpec(raw: unknown, where: string): string {
  const spec = motionModule.parseMotionSpec(raw);
  if (!spec) throw new ModelValidationError(`motion on ${where} is not allowed: ${JSON.stringify(raw)} is not a valid motion setting`);
  const hz = motionModule.maxMotionFrequencyHz(spec);
  if (hz >= MAX_FLASH_HZ) throw new ModelValidationError(`motion on ${where} flashes about ${hz.toFixed(1)} times a second - the limit is under ${MAX_FLASH_HZ}`);
  return JSON.stringify(spec);
}
