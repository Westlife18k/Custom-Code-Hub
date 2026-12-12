import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

/** Name of the HttpOnly cookie that carries the customer session. */
export const SESSION_COOKIE = "bkay_session";

/** 30 days, matching the Max-Age sent with the cookie. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const KEY_LENGTH = 64;
const SALT_BYTES = 16;

/**
 * Signing key for session cookies.
 *
 * SESSION_SECRET is the intended source. ADMIN_PASSWORD is accepted as a
 * fallback so a deployment that already has an owner password keeps working
 * without extra configuration, and the final constant only exists so local
 * development can boot — it is never a valid production key.
 */
function signingSecret(): string {
  const configured = process.env["SESSION_SECRET"]?.trim();
  if (configured && configured.length >= 16) return configured;

  const adminPassword = process.env["ADMIN_PASSWORD"]?.trim();
  if (adminPassword && adminPassword.length >= 8) return `session:${adminPassword}`;

  return "bkay-development-only-session-key";
}

/**
 * Hashes a password with scrypt and a per-user random salt.
 * Format: scrypt$<saltHex>$<hashHex> — self-describing so the algorithm can be
 * changed later without guessing how existing rows were written.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const derived = await scrypt(password, salt, KEY_LENGTH);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

/** Constant-time verification; a malformed stored value never throws. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;

  let expected: Buffer;
  try {
    expected = Buffer.from(hashHex, "hex");
  } catch {
    return false;
  }
  if (expected.length !== KEY_LENGTH) return false;

  const derived = await scrypt(password, Buffer.from(saltHex, "hex"), KEY_LENGTH);
  return timingSafeEqual(expected, derived);
}

function sign(payload: string): string {
  return createHmac("sha256", signingSecret()).update(payload).digest("base64url");
}

/** Issues a signed, expiring session token for a user id. */
export function createSessionToken(userId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ uid: userId, exp: Date.now() + SESSION_TTL_MS }),
  ).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

/**
 * Returns the user id carried by a valid token, or null when the token is
 * missing, tampered with or expired.
 */
export function readSessionUserId(token: string | undefined | null): string | null {
  if (!token) return null;

  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;

  const expected = sign(payload);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      uid?: unknown;
      exp?: unknown;
    };
    if (typeof parsed.uid !== "string" || parsed.uid.length === 0) return null;
    if (typeof parsed.exp !== "number" || parsed.exp < Date.now()) return null;
    return parsed.uid;
  } catch {
    return null;
  }
}

/** Reads a single cookie value from a Cookie header without extra middleware. */
export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;

  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    return decodeURIComponent(part.slice(separator + 1).trim());
  }
  return null;
}

export function sessionCookie(token: string, secure: boolean): string {
  const attributes = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}

export function clearSessionCookie(secure: boolean): string {
  const attributes = [
    `${SESSION_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}
