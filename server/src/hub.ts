import { DurableObject } from "cloudflare:workers";
import { sha256Hex } from "./auth";
import {
  LOGIN_IP_LIMIT,
  LOGIN_USER_LIMIT,
  LOGIN_WINDOW_MS,
  SIGNUP_LIMIT,
  SIGNUP_WINDOW_MS,
} from "./constants";
import { migrate, Store, type UserRow } from "./db";
import { RateLimiter } from "./ratelimit";
import * as account from "./routes/account";
import { errorResponse, HttpError } from "./util";

export interface Env {
  HUB: DurableObjectNamespace<Hub>;
}

export class Hub extends DurableObject<Env> {
  /** Public so tests can replace it. */
  clock: () => number = Date.now;
  store: Store;
  loginUserLimiter = new RateLimiter(LOGIN_USER_LIMIT, LOGIN_WINDOW_MS);
  loginIpLimiter = new RateLimiter(LOGIN_IP_LIMIT, LOGIN_WINDOW_MS);
  signupLimiter = new RateLimiter(SIGNUP_LIMIT, SIGNUP_WINDOW_MS);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage.sql);
    ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage.sql);
    });
  }

  now(): number {
    return this.clock();
  }

  /** Closes the sockets of revoked sessions. Task 4 implements it. */
  closeSessions(_tokenHashes: string[]): void {}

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
    }
    throw new HttpError(404, "not_found", "no such route");
  }
}
