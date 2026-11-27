import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Per-agent API keys: "al_live_" + 43 base64url chars (256 random bits).
 * Only the SHA-256 hex digest is stored. A fast hash is correct here because
 * the input is high-entropy random data, not a human password.
 */
export const AGENT_KEY_PREFIX = "al_live_";
const KEY_PATTERN = /^al_live_[A-Za-z0-9_-]{43}$/;

export interface GeneratedKey {
  key: string;
  hash: string;
  prefix: string;
}

export function generateAgentKey(): GeneratedKey {
  const key = AGENT_KEY_PREFIX + randomBytes(32).toString("base64url");
  return { key, hash: hashSecret(key), prefix: displayPrefix(key) };
}

export function isWellFormedAgentKey(value: string | null | undefined): value is string {
  return typeof value === "string" && KEY_PATTERN.test(value);
}

export function hashSecret(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** First 12 characters, safe to show in the UI to tell keys apart. */
export function displayPrefix(key: string): string {
  return key.slice(0, 12);
}

/** Random URL-safe token for invitation links. */
export function generateToken(bytes = 32): { token: string; hash: string } {
  const token = randomBytes(bytes).toString("base64url");
  return { token, hash: hashSecret(token) };
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
