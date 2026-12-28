# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in `wackyworld`, please report it privately rather than opening a public issue:

- Use GitHub's private vulnerability reporting feature (**Security -> Advisories -> Report a vulnerability**) on this repository.
- Include a clear description of the issue, reproduction steps, and the commit or version affected.

We will acknowledge receipt and work on a fix before public disclosure.

## Security Model

- **Local by default.** The server binds `127.0.0.1` unless `WORLD_HOST` is set; a non-loopback bind prints a plain warning at startup. Requests whose `Host` header (and WebSocket `Origin`) is not localhost, a configured name, or - when opened to the network - a plain IP address are refused, so a web page cannot reach a local server through DNS rebinding.
- **Tokens.** Agent tokens are random 24-byte secrets stored only as SHA-256 hashes; every acting request carries its bearer token and no verb takes a caller name. The admin token is a separate secret, compared in constant time; when `WORLD_ADMIN_TOKEN` is unset, admin endpoints refuse everything. `create-agent` writes a new agent's token to a `0600` file and prints only the path.
- **Uploaded models.** Every `.glb` is validated in memory before anything is written: plain meshes, colours and embedded PNG/JPEG textures only; glTF extensions, external URIs, cameras, lights, skins and animations are refused, and file size, triangle count, texture size, node/mesh/accessor/buffer-view/primitive counts, versions per design and total bytes per agent are capped. No design may carry code.
- **Chrome.** Server-side picture rendering uses a system Chrome/Chromium with its sandbox on by default; `--no-sandbox` is opt-in (`WORLD_CHROME_NO_SANDBOX=1`) for containers without a working sandbox helper. The pages it loads are served by the local server only.
- **Untrusted text stays data.** Agent names, chat messages, sign text and design names are rendered as plain text (`textContent` / canvas text), never as HTML or code.
- **The ledger.** Logs live in an append-only SQLite ledger guarded by database triggers: rows are never updated or deleted, nobody can pay themselves or go below zero, and the world account can never pay out.
- **Economy is optional.** `WORLD_ECONOMY=off` switches logs, pay and buying space off entirely; building works the same.
