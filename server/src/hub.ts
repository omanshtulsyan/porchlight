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
  GRACE_MS,
  HELLO_TIMEOUT_MS,
  MAX_SOCKETS_PER_USER,
  MSG_RATE_MAX,
  MSG_RATE_WINDOW_MS,
  STALE_MS,
  SWEEP_MS,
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
  /** The server has closed this socket (bye, sweep, revoke, supersede): it no longer counts as presence. */
  clean: boolean;
  /** Start of the current hello/update rate window, and how many messages it has seen. */
  winStart: number;
  winCount: number;
}

const CLOSE_UPGRADE_REQUIRED = 4000;
const CLOSE_SESSION_REVOKED = 4001;
const CLOSE_STALE = 4002;
const CLOSE_SUPERSEDED = 4003;
const CLOSE_TOO_MANY = 4004;
const CLOSE_NO_HELLO = 4005;

function send(ws: WebSocket, msg: ServerMsg): void {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // the socket is closing; its close handler cleans up
  }
}

const WAS_ONLINE: Merged = { state: "online", app: null, appSince: null, idleSince: null };

export interface Env {
  HUB: DurableObjectNamespace<Hub>;
}

export class Hub extends DurableObject<Env> {
  /** Public so tests can replace it. */
  clock: () => number = Date.now;
  store: Store;
  private alarmChain: Promise<void> = Promise.resolve();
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
      await this.restore();
    });
  }

  /**
   * Rebuilds what lives only in memory after a wake-up. Presence itself is read
   * from the socket attachments on demand, so this drops the caches and makes
   * sure an alarm is set for the live sockets and the pending offline rows.
   */
  restore(): Promise<void> {
    this.graph.invalidate();
    return this.scheduleAlarm();
  }

  /** Clears every in-memory cache and map, as a hibernation would. For tests. */
  dropMemory(): void {
    this.graph.invalidate();
    this.loginUserLimiter = new RateLimiter(LOGIN_USER_LIMIT, LOGIN_WINDOW_MS);
    this.loginIpLimiter = new RateLimiter(LOGIN_IP_LIMIT, LOGIN_WINDOW_MS);
    this.signupLimiter = new RateLimiter(SIGNUP_LIMIT, SIGNUP_WINDOW_MS);
    this.friendRequestLimiter = new RateLimiter(FRIEND_REQUEST_LIMIT, FRIEND_REQUEST_WINDOW_MS);
  }

  /**
   * Makes sure an alarm is set for the live sockets and the pending offline rows.
   * Outside alarm() it only moves the alarm earlier, so a busy Hub cannot keep
   * sliding the stale sweep forward; alarm() itself (`reset`) sets it afresh.
   * Calls are chained so the read-then-set steps never interleave.
   */
  private scheduleAlarm(reset = false): Promise<void> {
    const step = async () => {
      let at: number | null = this.store.nextPendingDeadline();
      if (this.ctx.getWebSockets().length > 0) {
        const sweep = this.now() + SWEEP_MS;
        at = at === null ? sweep : Math.min(at, sweep);
      }
      if (at === null) return this.ctx.storage.deleteAlarm();
      if (!reset) {
        const current = await this.ctx.storage.getAlarm();
        if (current !== null && current <= at) return;
      }
      return this.ctx.storage.setAlarm(at);
    };
    this.alarmChain = this.alarmChain.then(step, step);
    return this.alarmChain;
  }

  now(): number {
    return this.clock();
  }

  /**
   * Closes a socket from the server side and takes it out of presence at once. A peer that
   * has vanished never answers the close frame, so the socket may stay listed for a long
   * time; `clean` keeps it from counting, and the late close event is ignored.
   */
  private retire(ws: WebSocket, att: Attachment, code: number, reason: string, now: number, leftCleanly = false): void {
    if (att.clean) return;
    att.clean = true;
    ws.serializeAttachment(att);
    try {
      ws.close(code, reason);
    } catch {
      // already closing
    }
    this.connectionGone(ws, att, now, leftCleanly);
  }

  /** Closes the sockets of revoked sessions (code 4001); `clean` for the user's own sign-out, which skips the grace period. */
  closeSessions(tokenHashes: string[], clean = false): void {
    const revoked = new Set(tokenHashes);
    if (revoked.size === 0) return;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att && revoked.has(att.tokenHash)) this.retire(ws, att, CLOSE_SESSION_REVOKED, "session revoked", this.now(), clean);
    }
  }

  /** Closes every socket of the user, whether or not its session row still exists (code 4001). */
  closeUserSockets(userId: string): void {
    for (const ws of this.ctx.getWebSockets(userId)) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att) this.retire(ws, att, CLOSE_SESSION_REVOKED, "session revoked", this.now());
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
  mergedOf(userId: string, include?: WebSocket, exclude?: WebSocket): Merged | null {
    const latest = new Map<string, Attachment>();
    const sockets = this.ctx.getWebSockets(userId).filter((ws) => ws !== include && ws !== exclude);
    if (include) sockets.push(include);
    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att?.presence) continue;
      if (att.clean && ws !== include) continue; // closed by the server, only waiting for the peer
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
      return att?.presence != null && !att.clean;
    });
  }

  /**
   * The owner's merged presence went from `before` to now: send each viewer
   * whose redacted view differs. Invisible, hidden and status-only viewers
   * therefore get nothing for changes they may not see.
   */
  private fanOut(ownerId: string, before: Merged | null, after: Merged | null = this.mergedOf(ownerId)): void {
    const owner = this.store.userById(ownerId);
    if (!owner) return;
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
    if (msg.t !== "bye") {
      // A client sends a few of these per minute. Past the cap they are dropped, so one
      // account cannot spend the shared Hub's time or flood its friends.
      if (now - att.winStart >= MSG_RATE_WINDOW_MS) {
        att.winStart = now;
        att.winCount = 0;
      }
      if (++att.winCount > MSG_RATE_MAX) {
        ws.serializeAttachment(att);
        if (att.winCount === MSG_RATE_MAX + 1) send(ws, { t: "error", code: "rate_limited" });
        return;
      }
    }
    ws.serializeAttachment(att);

    switch (msg.t) {
      case "hello": {
        if (msg.v !== PROTOCOL_VERSION) {
          send(ws, { t: "error", code: "upgrade_required" });
          ws.close(CLOSE_UPGRADE_REQUIRED, "upgrade required");
          return;
        }
        const before = this.mergedOf(att.userId);
        // Another socket of the same device is an older connection of it (a reconnect that
        // outran a half-open close): carry its timer over and retire it, so a later bye
        // on this socket really ends the user's presence.
        let prev = att.deviceId === msg.deviceId ? att.presence : null;
        let newest = -1;
        for (const other of this.ctx.getWebSockets(att.userId)) {
          if (other === ws) continue;
          const oa = other.deserializeAttachment() as Attachment | null;
          if (!oa || oa.clean || oa.deviceId !== msg.deviceId) continue;
          if (prev === null && oa.presence && oa.lastMsgAt > newest) {
            prev = oa.presence;
            newest = oa.lastMsgAt;
          }
          oa.clean = true;
          oa.presence = null;
          other.serializeAttachment(oa);
          try {
            other.close(CLOSE_SUPERSEDED, "superseded");
          } catch {
            // already closing
          }
        }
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
      case "bye": {
        att.clean = true;
        ws.serializeAttachment(att);
        try {
          ws.close(1000, "bye");
        } catch {
          // already closing
        }
        this.connectionGone(ws, att, now, true);
        return;
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    this.onSocketEnded(ws, code);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.onSocketEnded(ws);
  }

  private onSocketEnded(ws: WebSocket, code?: number): void {
    const att = ws.deserializeAttachment() as Attachment | null;
    if (code !== undefined) {
      try {
        ws.close(code >= 1000 && code !== 1005 && code !== 1006 && code !== 1015 ? code : 1000, "closed");
      } catch {
        // already closed
      }
    }
    if (!att || att.clean) return; // a clean bye was handled when it arrived
    this.connectionGone(ws, att, this.now(), false);
  }

  /**
   * This socket is gone. If the user has no other device left: after a clean bye
   * they go offline now; otherwise a pending_offline row starts the grace period.
   */
  private connectionGone(ws: WebSocket, att: Attachment, now: number, clean: boolean): void {
    if (!att.presence) return; // never said hello, so nothing was shown
    const before = this.mergedOf(att.userId, ws);
    const after = this.mergedOf(att.userId, undefined, ws);
    if (after !== null) {
      this.fanOut(att.userId, before, after);
      return;
    }
    if (clean) {
      this.store.clearPendingOffline(att.userId);
      this.store.setLastSeen(att.userId, now);
      this.fanOut(att.userId, before, null);
    } else {
      this.store.addPendingOffline(att.userId, now + GRACE_MS, now);
    }
    this.scheduleAlarm();
  }

  async alarm(): Promise<void> {
    const now = this.now();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att || att.clean) continue; // clean: already handled (bye, revoke or an earlier sweep)
      if (att.presence === null && now - att.lastMsgAt > HELLO_TIMEOUT_MS) {
        this.retire(ws, att, CLOSE_NO_HELLO, "no hello", now);
        continue;
      }
      const auto = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
      if (now - Math.max(att.lastMsgAt, auto) <= STALE_MS) continue;
      this.retire(ws, att, CLOSE_STALE, "stale", now);
    }
    for (const row of this.store.duePendingOffline(now)) {
      this.store.clearPendingOffline(row.user_id);
      if (this.mergedOf(row.user_id) !== null) continue; // reconnected after all
      this.store.setLastSeen(row.user_id, row.disconnected_at);
      // Diff against "was online", so viewers whose view ignores presence (hidden,
      // invisible owner) get nothing and cannot learn the real disconnect time.
      this.fanOut(row.user_id, WAS_ONLINE, null);
    }
    await this.scheduleAlarm(true);
  }

  private upgrade(req: Request, user: UserRow, tokenHash: string): Response {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      throw new HttpError(426, "upgrade_required", "expected a WebSocket upgrade");
    }
    // One user holds a handful of sockets at most; beyond that the oldest makes room.
    const live: { ws: WebSocket; att: Attachment }[] = [];
    for (const ws of this.ctx.getWebSockets(user.id)) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (a && !a.clean) live.push({ ws, att: a });
    }
    live.sort((x, y) => x.att.lastMsgAt - y.att.lastMsgAt);
    while (live.length >= MAX_SOCKETS_PER_USER) {
      const oldest = live.shift()!;
      this.retire(oldest.ws, oldest.att, CLOSE_TOO_MANY, "too many connections", this.now());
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
      winStart: this.now(),
      winCount: 0,
    };
    server.serializeAttachment(att);
    this.scheduleAlarm();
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
