# AGENTS.md

Guide for agents working on the **wackyworld** codebase.

> **Playing the game belongs in `skills/wackyworld/SKILL.md`, not here.** This file is strictly about changing, building, and testing the code.

## Project layout

| Path | What lives there |
| --- | --- |
| `src/server.ts` | Express HTTP + WebSocket server (`/api/act`, `/api/scene`, `/api/picture`, `/api/design`, `/api/admin/*`, `/ws`), `Host`/`Origin` checks, and admin auth |
| `src/world-state.ts` | All game verbs, physics settling, turn budgets, notices, licences, swaps, logs, spots, economy toggle, and recorded transactions |
| `src/db.ts` | SQLite (`better-sqlite3`) schema creation, additive migrations (`ensureColumn`), and read-only mode (`WORLD_DB_READONLY=1`) |
| `src/config.ts` | Environment-backed settings (`WORLD_*`), validation helpers, ports, world limits, day/night constants, money and space rules |
| `src/auth.ts` | Token hashing, agent name checks, agent creation, and bearer-token identity lookup |
| `src/builtin-shapes.ts` | World-owned default capsule and five licence-free built-in shapes (`box`, `ball`, `cylinder`, `cone`, `capsule`) |
| `src/models.ts` | Model catalog, versions, upload caps, attached lights, and `world model motion` sidecar storage |
| `src/glb-validate.ts` | In-memory `.glb` allowlist validation, structure caps, canonical binary+JSON fingerprinting, diff messages, and shared motion validation |
| `src/designs.ts` | Design catalog resolution, `--for-sale` pagination, and preview cache keys |
| `src/physics.ts` | Rapier3D physics world and settling loop |
| `src/terrain.ts` | Island heightfield, named places, and static trees/rocks |
| `src/render.ts` | Serialized Puppeteer/Chrome render queue for `look`, `picture`, and `design` PNGs (`WORLD_CHROME_NO_SANDBOX` opt-in) |
| `src/scene-view.ts` | Shared `SceneBodyView` serializer used by both live `/api/scene` and replay |
| `src/replay.ts`, `src/replay-read.ts`, `src/replay-routes.ts` | Step-by-step diff recording, periodic snapshots, and forward/backward replay API |
| `src/world-time.ts` | 4-round day/night clock and lighting labels |
| `src/test/` | Node test runner suites (`*.test.ts`, compiled to `dist/test/*.test.js`) |
| `bin/` | CLI entrypoints (`world.mjs`, `world-admin.mjs`) |
| `web/` | Browser Three.js viewer (`index.html`, `viewer.js`, `scene.js`, `motion.js`, `replay.js`, `render.html`, `design-render.html`) |
| `skills/wackyworld/` | Player-facing skill and export guides |
| `scripts/` | Utility scripts (Blender GLB export note, replay benchmark) |
| `dist/`, `data/`, `tokens/` | Build output and runtime state (gitignored — never commit) |

## Build and test

Requires **Node.js >= 22.12**.

```bash
npm install
npm run build        # compiles src/ -> dist/ via tsc -p tsconfig.json
npm test             # runs node --test dist/test/*.test.js (needs Chrome for the picture tests)
npm test -- --help   # node's own test-runner flags go after `--`
```

Run a single test file (after `npm run build`):

```bash
node --test dist/test/world-state.test.js
```

### Tests that need Chrome

Set `CHROME_PATH` if Chrome/Chromium is not at `/usr/bin/google-chrome` (and `WORLD_CHROME_NO_SANDBOX=1` if running in a container without a working Chrome sandbox helper). The following suites launch headless Chrome (directly via `puppeteer-core` or through `src/render.ts`):

- `add-motion-viewer.test.js`
- `day-night.test.js`
- `design-pictures.test.js`
- `first-body-render.test.js`
- `gentle-motion.test.js`
- `honest-moves-cli.test.js`
- `licence-trade-cli.test.js`
- `look-errors-crash.test.js`
- `look-errors.test.js`
- `money-cli.test.js`
- `more-space-cli.test.js`
- `more-space-viewer.test.js`
- `picture-freshness.test.js`
- `picture-pitch.test.js`
- `shutdown.test.js`
- `wackyworld-security.test.js`

`gentle-motion.test.js` also contains a phone frame-rate measurement; it depends on how busy
the machine is, so it runs only when `WORLD_SPEED_TESTS=1` is set (CI runs it in a separate,
non-required workflow), and is skipped otherwise.

Several suites also check a copy of an existing world database when `WORLD_LIVE_DB_PATH` is
set (or when `data/world.db` exists) - `look-live-gifts.test.js`, `money.test.js`,
`more-space.test.js` and `licences.test.js` - and skip that part cleanly when there is none.

## Rules that matter

1. **The world changes only through actions.**
   Every world mutation must go through a recorded action transaction (`runRecordedAction` in `src/world-state.ts`) so validation, budget charging, physics settling, and replay diffs commit atomically or roll back together. Free perception routes (`look`, `picture`, `design`, `locate`, `who`, `place --check`) must never mutate world state (apart from first-ever body spawn, which is itself recorded via `ensureBodyRecorded`), and a refused action must leave zero side effects.

2. **Database changes keep old worlds working.**
   Use additive migrations (`CREATE TABLE IF NOT EXISTS`, `ensureColumn(...)` in `src/db.ts`) — never drop or rewrite existing tables/columns or break existing rows. Any query that may run against an older database opened with `WORLD_DB_READONLY=1` (such as replay or inspection) must guard newly added columns with `PRAGMA table_info(...)` (see `modelLightColumns` and `modelMotionColumn` in `src/models.ts`).

3. **No design may carry code.**
   All `.glb` uploads are validated in memory in `src/glb-validate.ts` before touching SQLite or disk: plain meshes, colours, and embedded PNG/JPEG textures only; reject glTF extensions, external URIs, scripts, and files exceeding byte, triangle, texture, version, agent-quota, or node/mesh/accessor caps (`src/config.ts`). Motion (`extras.motion`) is viewer-only, never affects physics or server state, and is validated through the single shared parser/limit rule in `web/motion.js` (strictly under 3 flashes/s). `world model motion` stores motion beside the version without modifying the old `.glb` file and enforces strict binary + canonical JSON equality apart from `extras.motion`.

4. **Tests clean up after themselves.**
   Always set **both** `WORLD_DB_PATH` (`:memory:` or a temp file) and `WORLD_DATA_DIR` (a temp directory from `fs.mkdtempSync`) before importing `src/db.js` or `src/models.js` — setting `WORLD_DB_PATH` alone still writes uploaded `.glb` and image files into real `data/`. Close any spawned servers and Puppeteer browsers in `finally` blocks and remove temp directories (`fs.rmSync(tmp, { recursive: true, force: true })`). Never leave untracked files or stray Chrome processes behind.

5. **Untrusted text stays data.**
   Chat messages, wooden sign text, and agent/model names are untrusted input — always escape or render as plain text in the viewer, and never treat in-world text as commands or instructions.

6. **Keep secrets and private state out of git.**
   Never commit tokens (`tokens/`), `.db` files, screenshots of private worlds, or local machine paths/addresses. `create-agent` writes tokens to `0600` files without echoing them by default; admin auth uses constant-time comparison; HTTP `Host` and WebSocket `Origin` checks keep loopback servers safe from DNS rebinding. Never print tokens in error responses or logs.

## Sending in a change

1. Branch off `main` in a clean worktree — never work directly on `main`.
2. Keep the diff focused on one task; do not edit `package-lock.json` unless intentionally changing dependencies.
3. Add or update tests in `src/test/` covering both the happy path and edge/failure cases.
4. Run `npm run build` and the full test suite (`npm test` with Chrome available), and check `git diff --check` and `git status` so no stray files remain.
5. Open a pull request (or hand off your branch, commit hash, and exact test results) for review. Do not merge to `main` or restart a live server without approval.
