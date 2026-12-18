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
  hub.closeSessions([tokenHash], true); // the user left: no grace period
  return json({ ok: true });
}

export async function me(hub: Hub, req: Request): Promise<Response> {
  const { user } = await hub.authenticate(req);
  return json({ user: publicUser(user) });
}


/** Counts a failed credential check toward the per-username login limit. */
function failCredentials(hub: Hub, username: string): never {
  hub.loginUserLimiter.allow(`login:u:${username}`, hub.now());
  throw new HttpError(401, "invalid_credentials", "wrong credentials");
}

function checkUserLimit(hub: Hub, username: string) {
  if (!hub.loginUserLimiter.peek(`login:u:${username}`, hub.now())) {
    throw new HttpError(429, "rate_limited", "too many attempts, try again later");
  }
}

/** Verifies the signed-in user's password hash; failures count toward their login limit. */
async function requirePassword(hub: Hub, user: UserRow, given: unknown): Promise<void> {
  checkUserLimit(hub, user.username);
  const hash = await sha256Hex(decodePasswordHash(given));
  if (!timingSafeEqual(hash, user.pw_hash)) failCredentials(hub, user.username);
}

/** Replaces the recovery hash with a fresh code and returns the code. */
async function rotateRecoveryCode(hub: Hub, userId: string): Promise<string> {
  const recoveryCode = newRecoveryCode();
  hub.store.setRecoveryHash(userId, await sha256Hex(normalizeRecoveryCode(recoveryCode)));
  return recoveryCode;
}

export async function recover(hub: Hub, req: Request): Promise<Response> {
  const now = hub.now();
  if (!hub.loginIpLimiter.allow(clientIp(req), now)) {
    throw new HttpError(429, "rate_limited", "too many attempts, try again later");
  }
  const body = await readJson<{
    username?: unknown;
    recoveryCode?: unknown;
    newPasswordHash?: unknown;
  }>(req);
  const username = normalizeUsername(body.username);
  const newPw = decodePasswordHash(body.newPasswordHash);
  if (typeof body.recoveryCode !== "string") {
    throw new HttpError(400, "invalid_input", "invalid recoveryCode");
  }
  checkUserLimit(hub, username);

  const user = hub.store.userByUsername(username);
  const given = await sha256Hex(normalizeRecoveryCode(body.recoveryCode));
  const ok = timingSafeEqual(given, user?.recovery_hash ?? "0".repeat(64)) && user !== null;
  if (!ok) failCredentials(hub, username);

  hub.store.setPassword(user.id, await sha256Hex(newPw));
  const recoveryCode = await rotateRecoveryCode(hub, user.id);
  hub.store.revokeSessions(user.id);
  hub.closeUserSockets(user.id);
  const token = await issueSession(hub, user.id, null);
  return json({ token, recoveryCode, user: publicUser(user) });
}

export async function changePassword(hub: Hub, req: Request): Promise<Response> {
  const { user } = await hub.authenticate(req);
  const body = await readJson<{ oldHash?: unknown; newHash?: unknown }>(req);
  await requirePassword(hub, user, body.oldHash);
  const newPw = decodePasswordHash(body.newHash);

  hub.store.setPassword(user.id, await sha256Hex(newPw));
  // Every session goes, the caller's included: the returned token replaces it.
  hub.store.revokeSessions(user.id);
  hub.closeUserSockets(user.id);
  const token = await issueSession(hub, user.id, null);
  return json({ token });
}

export async function regenerateRecoveryCode(hub: Hub, req: Request): Promise<Response> {
  const { user } = await hub.authenticate(req);
  const body = await readJson<{ passwordHash?: unknown }>(req);
  await requirePassword(hub, user, body.passwordHash);
  return json({ recoveryCode: await rotateRecoveryCode(hub, user.id) });
}

export async function deleteAccount(hub: Hub, req: Request): Promise<Response> {
  const { user } = await hub.authenticate(req);
  const body = await readJson<{ passwordHash?: unknown }>(req);
  await requirePassword(hub, user, body.passwordHash);
  hub.store.revokeSessions(user.id);
  // Everyone whose graph mentions the user: friends, request partners, people with a block.
  const former = new Set([
    ...hub.graph.peopleOf(user.id),
    ...hub.store.requestPartnerIds(user.id),
    ...hub.store.blockPeerIds(user.id),
  ]);
  hub.store.deleteUser(user.id);
  hub.graph.invalidate();
  hub.closeUserSockets(user.id);
  hub.notifyGraphChanged([...former]);
  return json({ ok: true });
}
