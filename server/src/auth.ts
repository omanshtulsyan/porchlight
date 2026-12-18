import { DISPLAY_NAME_MAX, PASSWORD_HASH_BYTES, USERNAME_RE } from "./constants";
import { HttpError } from "./util";

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 32 random bytes, base64url, no padding (43 chars). */
export function newToken(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const data = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** XXXXX-XXXXX-XXXXX-XXXXX, alphabet A-Z2-7 (100 bits). */
export function newRecoveryCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  const chars = Array.from(bytes, (b) => B32[b & 31]);
  const groups: string[] = [];
  for (let i = 0; i < 20; i += 5) groups.push(chars.slice(i, i + 5).join(""));
  return groups.join("-");
}

export function normalizeRecoveryCode(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Standard base64 of exactly 32 bytes. */
export function decodePasswordHash(b64: unknown): Uint8Array {
  if (typeof b64 !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw new HttpError(400, "invalid_input", "invalid passwordHash");
  }
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    throw new HttpError(400, "invalid_input", "invalid passwordHash");
  }
  if (bin.length !== PASSWORD_HASH_BYTES) {
    throw new HttpError(400, "invalid_input", "invalid passwordHash");
  }
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export function normalizeUsername(s: unknown): string {
  if (typeof s !== "string") throw new HttpError(400, "invalid_input", "invalid username");
  const u = s.toLowerCase();
  if (!USERNAME_RE.test(u)) {
    throw new HttpError(400, "invalid_input", "username must be 3-20 characters: a-z, 0-9, _");
  }
  return u;
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

/** Drop control characters and unpaired surrogates (which JSON.stringify would emit as \udXXX escapes). */
export function stripUnsafe(s: string): string {
  return s.replace(CONTROL, "").replace(/\p{Cs}/gu, "");
}

export function cleanName(s: unknown, max = DISPLAY_NAME_MAX): string {
  if (typeof s !== "string") throw new HttpError(400, "invalid_input", "invalid name");
  const c = stripUnsafe(s).trim();
  if (c.length === 0 || c.length > max) {
    throw new HttpError(400, "invalid_input", `name must be 1-${max} characters`);
  }
  return c;
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
