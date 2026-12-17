import {
  cleanName,
  decodePasswordHash,
  newRecoveryCode,
  newToken,
  normalizeRecoveryCode,
  normalizeUsername,
  sha256Hex,
  timingSafeEqual,
} from "../auth";
import { DEVICE_NAME_MAX } from "../constants";
import type { UserRow } from "../db";
import type { Hub } from "../hub";
import { HttpError, json, newId, readJson } from "../util";

export function publicUser(u: UserRow) {
  return { id: u.id, username: u.username, displayName: u.display_name };
}

function clientIp(req: Request): string {
  return req.headers.get("CF-Connecting-IP") ?? "unknown";
}

async function issueSession(hub: Hub, userId: string, deviceName: string | null): Promise<string> {
  const token = newToken();
  hub.store.createSession({
    tokenHash: await sha256Hex(token),
    userId,
    deviceName,
    now: hub.now(),
  });
  return token;
}

export async function signup(hub: Hub, req: Request): Promise<Response> {
  if (!hub.signupLimiter.allow(clientIp(req), hub.now())) {
    throw new HttpError(429, "rate_limited", "too many sign-ups, try again later");
  }
  const body = await readJson<{ username?: unknown; passwordHash?: unknown }>(req);
  const typed = typeof body.username === "string" ? body.username : "";
  const username = normalizeUsername(body.username);
  const pw = decodePasswordHash(body.passwordHash);
  // The display name defaults to the username exactly as typed.
  const displayName = cleanName(typed);

  const recoveryCode = newRecoveryCode();
  const id = newId();
  const created = hub.store.createUser({
    id,
    username,
    displayName,
    pwHash: await sha256Hex(pw),
    recoveryHash: await sha256Hex(normalizeRecoveryCode(recoveryCode)),
    now: hub.now(),
  });
  if (!created) throw new HttpError(409, "username_taken", "that username is taken");

  const token = await issueSession(hub, id, null);
  const user = hub.store.userById(id)!;
  return json({ token, recoveryCode, user: publicUser(user) });
}

export async function login(hub: Hub, req: Request): Promise<Response> {
  const now = hub.now();
  if (!hub.loginIpLimiter.allow(clientIp(req), now)) {
    throw new HttpError(429, "rate_limited", "too many attempts, try again later");
  }
  const body = await readJson<{
    username?: unknown;
    passwordHash?: unknown;
    deviceName?: unknown;
  }>(req);
  const username = normalizeUsername(body.username);
  const pw = decodePasswordHash(body.passwordHash);

  const key = `login:u:${username}`;
  if (!hub.loginUserLimiter.peek(key, now)) {
    throw new HttpError(429, "rate_limited", "too many attempts, try again later");
  }

  const user = hub.store.userByUsername(username);
  const given = await sha256Hex(pw);
  // Compare against a dummy when the user is unknown so timing does not reveal existence.
  const ok = timingSafeEqual(given, user?.pw_hash ?? "0".repeat(64)) && user !== null;
  if (!ok) {
    hub.loginUserLimiter.allow(key, now); // only failures count per username
    throw new HttpError(401, "invalid_credentials", "wrong username or password");
  }

  const deviceName =
    typeof body.deviceName === "string" && body.deviceName.trim()
      ? body.deviceName.trim().slice(0, DEVICE_NAME_MAX)
      : null;
  const token = await issueSession(hub, user.id, deviceName);
  return json({ token, user: publicUser(user) });
}

export async function logout(hub: Hub, req: Request): Promise<Response> {
  const { tokenHash } = await hub.authenticate(req);
  hub.store.deleteSession(tokenHash);
  return json({ ok: true });
}

export async function me(hub: Hub, req: Request): Promise<Response> {
  const { user } = await hub.authenticate(req);
  return json({ user: publicUser(user) });
}

