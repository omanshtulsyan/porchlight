import { DurableObject } from "cloudflare:workers";
import { sha256Hex } from "./auth";
import {
  PROTOCOL_VERSION,
  LOGIN_IP_LIMIT,
  LOGIN_USER_LIMIT,
  LOGIN_WINDOW_MS,
  SIGNUP_LIMIT,
  SIGNUP_WINDOW_MS,
  FRIEND_REQUEST_LIMIT,
  FRIEND_REQUEST_WINDOW_MS,
} from "./constants";
import { migrate, Store, type UserRow } from "./db";
import { ViewerGraph } from "./graph";
import { applyUpdate, mergeDevices, redact, type DevicePresence, type Merged } from "./presence";
import { parseClientMsg, type ClientMsg, type PresenceView, type ServerMsg } from "./protocol";
import { RateLimiter } from "./ratelimit";
import * as account from "./routes/account";
import * as social from "./routes/social";
import { errorResponse, HttpError } from "./util";

/** What each WebSocket carries across hibernation. Never persisted to SQLite. */
export interface Attachment {
  userId: string;
  tokenHash: string;
  deviceId: string | null;
  presence: DevicePresence | null;
  lastMsgAt: number;
  clean: boolean;
}

const CLOSE_UPGRADE_REQUIRED = 4000;
const CLOSE_SESSION_REVOKED = 4001;

function send(ws: WebSocket, msg: ServerMsg): void {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // the socket is closing; its close handler cleans up
  }
}

export interface Env {
  HUB: DurableObjectNamespace<Hub>;
}

export class Hub extends DurableObject<Env> {
  /** Public so tests can replace it. */
  clock: () => number = Date.now;
  store: Store;
  graph: ViewerGraph;
  loginUserLimiter = new RateLimiter(LOGIN_USER_LIMIT, LOGIN_WINDOW_MS);
  loginIpLimiter = new RateLimiter(LOGIN_IP_LIMIT, LOGIN_WINDOW_MS);
  signupLimiter = new RateLimiter(SIGNUP_LIMIT, SIGNUP_WINDOW_MS);
  friendRequestLimiter = new RateLimiter(FRIEND_REQUEST_LIMIT, FRIEND_REQUEST_WINDOW_MS);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage.sql);
    this.graph = new ViewerGraph(this.store);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage.sql);
    });
  }

  now(): number {
    return this.clock();
  }

  /** Closes the sockets of revoked sessions (code 4001). */
  closeSessions(tokenHashes: string[]): void {
    const revoked = new Set(tokenHashes);
    if (revoked.size === 0) return;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att && revoked.has(att.tokenHash)) ws.close(CLOSE_SESSION_REVOKED, "session revoked");
    }
  }

  /** These users' graphs changed: drop the caches and send each a refresh plus a new snapshot. */
  notifyGraphChanged(userIds: string[]): void {
    this.graph.invalidate();
    for (const userId of new Set(userIds)) {
      const sockets = this.helloSockets(userId);
      if (sockets.length === 0) continue;
      const snapshot: ServerMsg = { t: "snapshot", now: this.now(), people: this.snapshotFor(userId) };
      for (const ws of sockets) {
        send(ws, { t: "refresh" });
        send(ws, snapshot);
      }
    }
  }

  /** Re-send the owner's current view to every viewer (or just one), changed or not. */
  broadcastPresence(ownerId: string, onlyViewer?: string): void {
    const user = this.store.userById(ownerId);
    if (!user) return;
    const merged = this.mergedOf(ownerId);
    const viewers = onlyViewer === undefined ? this.graph.peopleOf(ownerId) : [onlyViewer];
    for (const viewerId of viewers) {
      const sockets = this.helloSockets(viewerId);
      if (sockets.length === 0) continue;
      const msg: ServerMsg = { t: "presence", now: this.now(), p: this.viewOf(user, merged, viewerId) };
      for (const ws of sockets) send(ws, msg);
    }
  }

  /** The owner's presence merged over all their connected devices, from the socket attachments. */
  mergedOf(userId: string): Merged | null {
    const latest = new Map<string, Attachment>();
    for (const ws of this.ctx.getWebSockets(userId)) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att?.presence) continue;
      // The same device on two sockets (a reconnect that outran the old close) counts once.
      const seen = latest.get(att.presence.deviceId);
      if (!seen || att.lastMsgAt >= seen.lastMsgAt) latest.set(att.presence.deviceId, att);
    }
    return mergeDevices([...latest.values()].map((a) => a.presence!));
  }

  /** Everyone the viewer may see, redacted for the viewer. */
  snapshotFor(viewerId: string): PresenceView[] {
    const merged = new Map<string, Merged | null>();
    const people: PresenceView[] = [];
    for (const ownerId of this.graph.peopleOf(viewerId)) {
      const owner = this.store.userById(ownerId);
      if (!owner) continue;
      if (!merged.has(ownerId)) merged.set(ownerId, this.mergedOf(ownerId));
      people.push(this.viewOf(owner, merged.get(ownerId)!, viewerId));
    }
    return people;
  }

  private viewOf(owner: UserRow, merged: Merged | null, viewerId: string): PresenceView {
    return redact(
      { id: owner.id, username: owner.username, displayName: owner.display_name },
      merged,
      {
        level: this.graph.level(owner.id, viewerId),
        invisibleSince: owner.invisible ? owner.invisible_since : null,
        lastSeen: owner.last_seen,
      },
    );
  }

  /** The viewer's sockets that have said hello. */
  private helloSockets(userId: string): WebSocket[] {
    return this.ctx.getWebSockets(userId).filter((ws) => {
      const att = ws.deserializeAttachment() as Attachment | null;
      return att?.presence != null;
    });
  }

  /**
   * The owner's merged presence went from `before` to now: send each viewer
   * whose redacted view differs. Invisible, hidden and status-only viewers
   * therefore get nothing for changes they may not see.
   */
  private fanOut(ownerId: string, before: Merged | null): void {
    const owner = this.store.userById(ownerId);
    if (!owner) return;
    const after = this.mergedOf(ownerId);
    for (const viewerId of this.graph.peopleOf(ownerId)) {
      const sockets = this.helloSockets(viewerId);
      if (sockets.length === 0) continue;
      const was = this.viewOf(owner, before, viewerId);
      const view = this.viewOf(owner, after, viewerId);
      if (JSON.stringify(was) === JSON.stringify(view)) continue;
      const msg: ServerMsg = { t: "presence", now: this.now(), p: view };
      for (const ws of sockets) send(ws, msg);
    }
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as Attachment | null;
    if (!att) return;
    if (typeof data !== "string") return send(ws, { t: "error", code: "invalid_message" });
    if (data === "ping") return; // normally answered by the auto-response
    let msg: ClientMsg;
    try {
      msg = parseClientMsg(data);
    } catch (e) {
      return send(ws, { t: "error", code: e instanceof HttpError ? e.code : "invalid_message" });
    }
    const now = this.now();
    att.lastMsgAt = now;
    ws.serializeAttachment(att);

    switch (msg.t) {
      case "hello": {
        if (msg.v !== PROTOCOL_VERSION) {
          send(ws, { t: "error", code: "upgrade_required" });
          ws.close(CLOSE_UPGRADE_REQUIRED, "upgrade required");
          return;
        }
        const before = this.mergedOf(att.userId);
        const prev = att.deviceId === msg.deviceId ? att.presence : null;
        att.deviceId = msg.deviceId;
        att.presence = applyUpdate(prev, msg, now);
        att.clean = false;
        ws.serializeAttachment(att);
        send(ws, { t: "snapshot", now, people: this.snapshotFor(att.userId) });
        this.store.clearPendingOffline(att.userId);
        this.fanOut(att.userId, before);
        return;
      }
      case "update": {
        if (!att.presence || att.deviceId === null) {
          send(ws, { t: "error", code: "hello_required" });
          return;
        }
        const before = this.mergedOf(att.userId);
        att.presence = applyUpdate(att.presence, { ...msg, deviceId: att.deviceId }, now);
        ws.serializeAttachment(att);
        this.fanOut(att.userId, before);
        return;
      }
      case "bye":
        return; // Task 5
    }
  }

  private upgrade(req: Request, user: UserRow, tokenHash: string): Response {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      throw new HttpError(426, "upgrade_required", "expected a WebSocket upgrade");
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, [user.id]);
    const att: Attachment = {
      userId: user.id,
      tokenHash,
      deviceId: null,
      presence: null,
      lastMsgAt: this.now(),
      clean: false,
    };
    server.serializeAttachment(att);
    return new Response(null, { status: 101, webSocket: client });
  }

  async authenticate(req: Request): Promise<{ user: UserRow; tokenHash: string }> {
    const m = /^Bearer (\S+)$/.exec(req.headers.get("Authorization") ?? "");
    if (!m) throw new HttpError(401, "unauthorized", "missing or invalid token");
    const tokenHash = await sha256Hex(m[1]);
    const session = this.store.sessionByHash(tokenHash);
    const user = session ? this.store.userById(session.user_id) : null;
    if (!session || !user) throw new HttpError(401, "unauthorized", "missing or invalid token");
    this.store.touchSession(tokenHash, this.now(), session.last_used_at);
    return { user, tokenHash };
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (e) {
      return errorResponse(e);
    }
  }

  private async route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const key = `${req.method} ${url.pathname}`;
    switch (key) {
      case "POST /v1/signup":
        return account.signup(this, req);
      case "POST /v1/login":
        return account.login(this, req);
      case "POST /v1/logout":
        return account.logout(this, req);
      case "GET /v1/me":
        return account.me(this, req);
      case "DELETE /v1/me":
        return account.deleteAccount(this, req);
      case "POST /v1/recover":
        return account.recover(this, req);
      case "POST /v1/password":
        return account.changePassword(this, req);
      case "POST /v1/recovery-code":
        return account.regenerateRecoveryCode(this, req);
      case "GET /ws": {
        const { user, tokenHash } = await this.authenticate(req);
        return this.upgrade(req, user, tokenHash);
      }
      case "GET /v1/graph":
        return social.getGraph(this, req);
      case "POST /v1/friends/requests":
        return social.sendRequest(this, req);
      case "POST /v1/blocks":
        return social.block(this, req);
      case "PUT /v1/settings":
        return social.updateSettings(this, req);
    }
    return this.routeDynamic(req, key, url.pathname);
  }

  /** Routes with a path parameter. */
  private routeDynamic(req: Request, key: string, path: string): Promise<Response> {
    const seg = path.split("/"); // ["", "v1", ...]
    if (seg[1] === "v1") {
      if (seg[2] === "friends" && seg[3] === "requests" && seg.length === 6 && req.method === "POST") {
        if (seg[5] === "accept") return social.acceptRequest(this, req, seg[4]);
        if (seg[5] === "decline") return social.declineRequest(this, req, seg[4]);
      }
      if (seg.length === 4 && seg[3] !== "") {
        const id = decodeURIComponent(seg[3]);
        if (key.startsWith("DELETE ") && seg[2] === "friends") return social.removeFriend(this, req, id);
        if (key.startsWith("DELETE ") && seg[2] === "blocks") return social.unblock(this, req, id);
        if (key.startsWith("PUT ") && seg[2] === "visibility") return social.setVisibility(this, req, id);
      }
    }
    throw new HttpError(404, "not_found", "no such route");
  }
}
