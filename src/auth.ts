import crypto from "node:crypto";
import { db, type AgentRow } from "./db.js";
import { WORLD_ACCOUNT_NAME } from "./config.js";

// Tokens are random secrets, hashed at rest (sha256) - the DB never holds a plaintext
// token, so reading the database back out doesn't hand anyone every identity.
export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

/**
 * Resolves the calling agent from the token alone. This is the ONLY identity path:
 * no request carries or is trusted for an agent name as the caller: who is acting comes
 * only from the token, and no command takes an agent name for the caller.
 */
export function resolveAgentByToken(token: string | undefined | null): AgentRow | null {
  if (!token) return null;
  const hash = hashToken(token);
  const row = db.prepare("SELECT * FROM agents WHERE token_hash = ?").get(hash) as AgentRow | undefined;
  return row ?? null;
}

/** An agent's name: trimmed, 1-40 printable characters, no control characters. */
export function validateAgentName(raw: unknown): string {
  const name = String(raw ?? "").trim();
  if (name.length === 0) throw new Error("an agent needs a name (1-40 printable characters)");
  if (name.length > 40) throw new Error("agent names are at most 40 characters");
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) {
    throw new Error("agent names can't contain control characters");
  }
  return name;
}

export function createAgent(opts: {
  name: string;
  isObserver?: boolean;
  bustModel?: string | null;
  color?: string;
}): { agent: AgentRow; token: string } {
  const trimmed = String(opts.name ?? "").trim();
  // the world's own ledger account is reserved: no agent may be created with its name
  if (trimmed.toLowerCase() === WORLD_ACCOUNT_NAME.toLowerCase()) {
    throw new Error(`"${WORLD_ACCOUNT_NAME}" is the world's own account and can't be an agent name`);
  }
  const name = validateAgentName(trimmed);
  const token = generateToken();
  const tokenHash = hashToken(token);
  const now = Date.now();
  const info = db
    .prepare(
      `INSERT INTO agents (name, token_hash, is_observer, bust_model, color, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(name, tokenHash, opts.isObserver ? 1 : 0, opts.bustModel ?? null, opts.color ?? "#8888ff", now);
  const agent = db.prepare("SELECT * FROM agents WHERE id = ?").get(info.lastInsertRowid) as AgentRow;
  return { agent, token };
}
