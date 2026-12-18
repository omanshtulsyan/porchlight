import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, bearer, hub, login, ph, post, signup, uname } from "./helpers";

async function body(r: Response): Promise<any> {
  return r.json();
}

describe("health", () => {
  it("answers from the Worker", async () => {
    const r = await api("/v1/health");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, protocol: 1 });
  });
});

describe("signup", () => {
  it("creates an account and returns token, recovery code and user", async () => {
    const n = uname();
    const r = await post("/v1/signup", { username: "Alice_" + n, passwordHash: ph("a") });
    expect(r.status).toBe(200);
    const b = await body(r);
    expect(b.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b.recoveryCode).toMatch(/^[A-Z2-7]{5}(-[A-Z2-7]{5}){3}$/);
    expect(b.user).toEqual({
      id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
      username: ("alice_" + n).toLowerCase(),
      displayName: "Alice_" + n,
    });
  });

  it("rejects duplicate usernames case-insensitively", async () => {
    const n = uname();
    await signup("Dup_" + n);
    const r = await post("/v1/signup", { username: "DUP_" + n.toUpperCase(), passwordHash: ph("x") });
    expect(r.status).toBe(409);
    expect((await body(r)).error.code).toBe("username_taken");
  });

  it("validates the username", async () => {
    for (const u of ["al", "has space", "x".repeat(21), "émile", ""]) {
      const r = await post("/v1/signup", { username: u, passwordHash: ph("a") });
      expect(r.status, u).toBe(400);
      expect((await body(r)).error.code).toBe("invalid_input");
    }
    const r = await post("/v1/signup", { passwordHash: ph("a") });
    expect(r.status).toBe(400);
  });

  it("validates the password hash", async () => {
    for (const h of ["AAAA", "", "!!!!", ph("a").slice(0, -4), 5]) {
      const r = await post("/v1/signup", { username: uname(), passwordHash: h });
      expect(r.status, String(h)).toBe(400);
      expect((await body(r)).error.code).toBe("invalid_input");
    }
  });

  it("rejects a non-JSON body", async () => {
    const r = await api("/v1/signup", { method: "POST", body: "not json" });
    expect(r.status).toBe(400);
  });

  it("rate limits to 5 sign-ups per hour per IP", async () => {
    const ip = { "CF-Connecting-IP": "9.9.9.9" };
    for (let i = 0; i < 5; i++) {
      const r = await post("/v1/signup", { username: uname(), passwordHash: ph("a") }, undefined, ip);
      expect(r.status).toBe(200);
    }
    const r = await post("/v1/signup", { username: uname(), passwordHash: ph("a") }, undefined, ip);
    expect(r.status).toBe(429);
    expect((await body(r)).error.code).toBe("rate_limited");
  });
});

describe("login", () => {
  it("works with any username case and returns a fresh token", async () => {
    const n = uname();
    const s = await signup("Rahul_" + n);
    const r = await login("RAHUL_" + n.toUpperCase(), s.passwordHash, "My Mac");
    expect(r.status).toBe(200);
    const b = await body(r);
    expect(b.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b.token).not.toBe(s.token);
    expect(b.user).toEqual(s.user);
    expect((await api("/v1/me", bearer(b.token))).status).toBe(200);
  });

  it("rejects a wrong password and an unknown user the same way", async () => {
    const s = await signup();
    for (const r of [await login(s.user.username, ph("wrong")), await login(uname(), ph("a"))]) {
      expect(r.status).toBe(401);
      expect((await body(r)).error.code).toBe("invalid_credentials");
    }
  });

  it("rate limits failed logins to 10 per 15 minutes per username", async () => {
    const s = await signup();
    for (let i = 0; i < 10; i++) {
      expect((await login(s.user.username, ph("wrong"))).status).toBe(401);
    }
    const r = await login(s.user.username, ph("wrong"));
    expect(r.status).toBe(429);
    expect((await body(r)).error.code).toBe("rate_limited");
    // the lock also applies to the right password until the window passes
    expect((await login(s.user.username, s.passwordHash)).status).toBe(429);
  });

  it("does not count successful logins toward the per-username limit", async () => {
    const s = await signup();
    for (let i = 0; i < 12; i++) {
      expect((await login(s.user.username, s.passwordHash)).status).toBe(200);
    }
  });

  it("rate limits to 30 attempts per 15 minutes per IP", async () => {
    const ip = { "CF-Connecting-IP": "8.8.8.8" };
    for (let i = 0; i < 30; i++) {
      const r = await post("/v1/login", { username: uname(), passwordHash: ph("a") }, undefined, ip);
      expect(r.status).toBe(401);
    }
    const r = await post("/v1/login", { username: uname(), passwordHash: ph("a") }, undefined, ip);
    expect(r.status).toBe(429);
  });
});

describe("me and logout", () => {
  it("requires a valid bearer token", async () => {
    const s = await signup();
    const ok = await api("/v1/me", bearer(s.token));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ user: s.user });
    for (const init of [undefined, bearer("garbage"), { headers: { Authorization: s.token } }]) {
      const r = await api("/v1/me", init);
      expect(r.status).toBe(401);
      expect((await body(r)).error.code).toBe("unauthorized");
    }
  });

  it("logout revokes only that session", async () => {
    const s = await signup();
    const other = await body(await login(s.user.username, s.passwordHash));
    const r = await api("/v1/logout", { method: "POST", ...bearer(s.token) });
    expect(r.status).toBe(200);
    expect((await api("/v1/me", bearer(s.token))).status).toBe(401);
    expect((await api("/v1/me", bearer(other.token))).status).toBe(200);
  });

  it("does not accept the token in a URL", async () => {
    const s = await signup();
    expect((await api(`/v1/me?token=${s.token}`)).status).toBe(401);
  });
});

describe("storage", () => {
  it("stores hashes, never the secrets", async () => {
    const s = await signup();
    await runInDurableObject(hub(), (_h, state) => {
      const sql = state.storage.sql;
      for (const row of sql.exec("SELECT token_hash FROM sessions").toArray()) {
        expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(row.token_hash).not.toBe(s.token);
      }
      const u = sql.exec("SELECT pw_hash, recovery_hash FROM users WHERE id = ?", s.user.id).one();
      expect(u.pw_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(u.pw_hash).not.toBe(s.passwordHash);
      expect(u.recovery_hash).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  it("migrates to schema version 1 with the expected tables", async () => {
    await runInDurableObject(hub(), (_h, state) => {
      const sql = state.storage.sql;
      expect(sql.exec("SELECT version FROM schema_version").one().version).toBe(1);
      const tables = sql
        .exec("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'")
        .toArray()
        .map((r) => r.name);
      for (const t of ["users", "sessions", "friendships", "friend_requests", "blocks", "visibility", "pending_offline"]) {
        expect(tables).toContain(t);
      }
    });
  });
});

describe("routing", () => {
  it("answers unknown paths with 404", async () => {
    const r = await api("/v1/nope");
    expect(r.status).toBe(404);
  });
});
