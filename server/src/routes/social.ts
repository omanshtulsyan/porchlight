import { cleanName, normalizeUsername } from "../auth";
import { FRIEND_CAP } from "../constants";
import type { FriendRequestRow, UserRow, VisibilityLevel } from "../db";
import type { Hub } from "../hub";
import { HttpError, json, newId, readJson } from "../util";
import { publicUser } from "./account";

const LEVELS: readonly string[] = ["full", "status", "hidden"];
const DEFAULT_LEVELS: readonly string[] = ["full", "status"];

function settingsOf(u: UserRow) {
  return { invisible: u.invisible === 1, defaultVisibility: u.default_visibility };
}

function requireUser(hub: Hub, id: unknown): UserRow {
  if (typeof id !== "string" || !id) throw new HttpError(400, "invalid_input", "invalid userId");
  const user = hub.store.userById(id);
  if (!user) throw new HttpError(404, "not_found", "no such user");
  return user;
}

/** Records the friendship, drops requests between the two and returns the new friend. */
function makeFriends(hub: Hub, me: UserRow, other: UserRow): UserRow {
  if (
    hub.store.friendCount(me.id) >= FRIEND_CAP ||
    hub.store.friendCount(other.id) >= FRIEND_CAP
  ) {
    throw new HttpError(409, "limit_reached", `friend limit of ${FRIEND_CAP} reached`);
  }
  hub.store.deleteRequestsBetween(me.id, other.id);
  hub.store.addFriendship(me.id, other.id, hub.now());
  // Fix each side's level now, so a later change of the default only reaches people added after it.
  hub.store.initVisibility(me.id, other.id, me.default_visibility);
  hub.store.initVisibility(other.id, me.id, other.default_visibility);
  hub.graph.invalidate();
  hub.notifyGraphChanged([me.id, other.id]);
  return other;
}

/** The request, if it is addressed to the signed-in user. Anyone else gets 404. */
function incomingRequest(hub: Hub, me: UserRow, id: string): FriendRequestRow {
  const r = hub.store.requestById(id);
  // A request from someone the user blocked is only a shadow for its sender.
  if (!r || r.to_id !== me.id || hub.store.hasBlock(me.id, r.from_id)) throw new HttpError(404, "not_found", "no such request");
  return r;
}

export async function getGraph(hub: Hub, req: Request): Promise<Response> {
  const { user } = await hub.authenticate(req);
  const store = hub.store;
  const people = hub.graph.peopleOf(user.id);
  const request = (r: FriendRequestRow, otherId: string) => {
    const other = store.userById(otherId);
    return other ? [{ id: r.id, user: publicUser(other), createdAt: r.created_at }] : [];
  };
  const visibility: Record<string, VisibilityLevel> = {};
  for (const [viewer, level] of store.explicitLevels(user.id)) {
    if (people.has(viewer)) visibility[viewer] = level;
  }
  return json({
    me: publicUser(user),
    settings: settingsOf(user),
    friends: store.friends(user.id).map(publicUser),
    incoming: store
      .incomingRequests(user.id)
      .filter((r) => !store.hasBlock(user.id, r.from_id))
      .flatMap((r) => request(r, r.from_id)),
    outgoing: store.outgoingRequests(user.id).flatMap((r) => request(r, r.to_id)),
    groups: [],
    blocks: store.blockedByUser(user.id).map(publicUser),
    visibility,
  });
}

export async function sendRequest(hub: Hub, req: Request): Promise<Response> {
  const { user } = await hub.authenticate(req);
  const body = await readJson<{ username?: unknown }>(req);
  const username = normalizeUsername(body.username);
  if (!hub.friendRequestLimiter.allow(user.id, hub.now())) {
    throw new HttpError(429, "rate_limited", "too many friend requests today");
  }
  const target = hub.store.userByUsername(username);
  if (!target) throw new HttpError(404, "not_found", "no such user");
  if (target.id === user.id) {
    throw new HttpError(400, "invalid_input", "you cannot add yourself");
  }
  if (hub.store.hasBlock(user.id, target.id)) {
    throw new HttpError(409, "blocked_by_you", "you blocked this user");
  }
  // Silent: the sender must not learn that they were blocked. They get the same pending
  // request any other sender gets, but it stays hidden from the blocker (see getGraph,
  // incomingRequest) and is removed when the block lifts.
  const shadow = hub.store.hasBlock(target.id, user.id);
  if (hub.store.areFriends(user.id, target.id)) {
    throw new HttpError(409, "already_friends", "already friends");
  }
  // They already asked us: asking back is accepting.
  if (!shadow && hub.store.requestBetween(target.id, user.id)) {
    return json({ status: "accepted", friend: publicUser(makeFriends(hub, user, target)) });
  }
  if (!hub.store.requestBetween(user.id, target.id)) {
    hub.store.createRequest({ id: newId(), fromId: user.id, toId: target.id, now: hub.now() });
    hub.graph.invalidate();
    hub.notifyGraphChanged(shadow ? [user.id] : [user.id, target.id]);
  }
  return json({ status: "sent" });
}

export async function acceptRequest(hub: Hub, req: Request, id: string): Promise<Response> {
  const { user } = await hub.authenticate(req);
  const r = incomingRequest(hub, user, id);
  const sender = hub.store.userById(r.from_id);
  if (!sender) throw new HttpError(404, "not_found", "no such request");
  return json({ friend: publicUser(makeFriends(hub, user, sender)) });
}

export async function declineRequest(hub: Hub, req: Request, id: string): Promise<Response> {
  const { user } = await hub.authenticate(req);
  const r = incomingRequest(hub, user, id);
  hub.store.deleteRequest(r.id);
  hub.graph.invalidate();
  hub.notifyGraphChanged([r.from_id, r.to_id]);
  return json({ ok: true });
}

export async function removeFriend(hub: Hub, req: Request, userId: string): Promise<Response> {
  const { user } = await hub.authenticate(req);
  if (!hub.store.removeFriendship(user.id, userId)) {
    throw new HttpError(404, "not_found", "not a friend");
  }
  hub.graph.invalidate();
  hub.notifyGraphChanged([user.id, userId]);
  return json({ ok: true });
}

export async function block(hub: Hub, req: Request): Promise<Response> {
  const { user } = await hub.authenticate(req);
  const body = await readJson<{ userId?: unknown }>(req);
  const target = requireUser(hub, body.userId);
  if (target.id === user.id) throw new HttpError(400, "invalid_input", "you cannot block yourself");
  hub.store.addBlock(user.id, target.id, hub.now());
  hub.graph.invalidate();
  hub.notifyGraphChanged([user.id, target.id]);
  return json({ ok: true });
}

export async function unblock(hub: Hub, req: Request, userId: string): Promise<Response> {
  const { user } = await hub.authenticate(req);
  hub.store.removeBlock(user.id, userId);
  hub.store.deleteRequestsBetween(user.id, userId); // shadow requests sent while blocked
  hub.graph.invalidate();
  hub.notifyGraphChanged([user.id, userId]);
  return json({ ok: true });
}

export async function setVisibility(hub: Hub, req: Request, viewerId: string): Promise<Response> {
  const { user } = await hub.authenticate(req);
  const body = await readJson<{ level?: unknown }>(req);
  if (typeof body.level !== "string" || !LEVELS.includes(body.level)) {
    throw new HttpError(400, "invalid_input", "level must be full, status or hidden");
  }
  if (!hub.graph.peopleOf(user.id).has(viewerId)) {
    throw new HttpError(404, "not_found", "no such person");
  }
  hub.store.setVisibility(user.id, viewerId, body.level as VisibilityLevel);
  hub.graph.invalidate();
  hub.broadcastPresence(user.id, viewerId);
  hub.notifyGraphChanged([user.id]);
  return json({ ok: true });
}

export async function updateSettings(hub: Hub, req: Request): Promise<Response> {
  const { user } = await hub.authenticate(req);
  const body = await readJson<{
    invisible?: unknown;
    defaultVisibility?: unknown;
    displayName?: unknown;
  }>(req);
  if (body.invisible !== undefined && typeof body.invisible !== "boolean") {
    throw new HttpError(400, "invalid_input", "invisible must be a boolean");
  }
  if (
    body.defaultVisibility !== undefined &&
    (typeof body.defaultVisibility !== "string" || !DEFAULT_LEVELS.includes(body.defaultVisibility))
  ) {
    throw new HttpError(400, "invalid_input", "defaultVisibility must be full or status");
  }
  const displayName = body.displayName === undefined ? undefined : cleanName(body.displayName);

  const people = hub.graph.peopleOf(user.id);
  if (typeof body.invisible === "boolean") {
    // The stamp is the moment invisible went on; staying on keeps it.
    const since = body.invisible ? (user.invisible ? user.invisible_since : hub.now()) : null;
    hub.store.setInvisible(user.id, body.invisible, since);
  }
  if (body.defaultVisibility !== undefined) {
    hub.store.setDefaultVisibility(user.id, body.defaultVisibility as "full" | "status");
  }
  if (displayName !== undefined) hub.store.setDisplayName(user.id, displayName);

  hub.graph.invalidate();
  if (body.invisible !== undefined || body.defaultVisibility !== undefined) {
    hub.broadcastPresence(user.id);
    hub.notifyGraphChanged([user.id]);
  }
  if (displayName !== undefined) hub.notifyGraphChanged([user.id, ...people]);
  const fresh = hub.store.userById(user.id)!;
  return json({ settings: settingsOf(fresh), me: publicUser(fresh) });
}
