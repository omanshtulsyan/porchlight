import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, bearer, del, hub, login, ph, post, signup } from "./helpers";

async function body(r: Response): Promise<any> {
  return r.json();
}

describe("recovery, password change, deletion", () => {
  it("recovers an account, case- and dash-insensitively, and rotates the code", async () => {
    const a = await signup();
    const r = await post("/v1/recover", {
      username: a.user.username.toUpperCase(),
      recoveryCode: a.recoveryCode.replaceAll("-", "").toLowerCase(),
      newPasswordHash: ph("new"),
    });
    expect(r.status).toBe(200);
    const rb = await body(r);
    expect(rb.recoveryCode).not.toBe(a.recoveryCode);
    expect(rb.user).toEqual(a.user); // the client needs no second request to learn who it is
    expect(rb.recoveryCode).toMatch(/^[A-Z2-7]{5}(-[A-Z2-7]{5}){3}$/);
    expect((await api("/v1/me", bearer(a.token))).status).toBe(401); // old session revoked
    expect((await api("/v1/me", bearer(rb.token))).status).toBe(200);
    expect((await login(a.user.username, ph("new"))).status).toBe(200);
    expect((await login(a.user.username, a.passwordHash)).status).toBe(401); // old password dead
    const old = await post("/v1/recover", {
      username: a.user.username,
      recoveryCode: a.recoveryCode,
      newPasswordHash: ph("z"),
    });
    expect(old.status).toBe(401); // old code dead
    // the fresh code works too
    const again = await post("/v1/recover", {
      username: a.user.username,
      recoveryCode: rb.recoveryCode,
      newPasswordHash: ph("z"),
    });
    expect(again.status).toBe(200);
  });

  it("rejects a malformed new password hash and an unknown user", async () => {
    const a = await signup();
    const bad = await post("/v1/recover", {
      username: a.user.username,
      recoveryCode: a.recoveryCode,
      newPasswordHash: "nope",
    });
    expect(bad.status).toBe(400);
    const unknown = await post("/v1/recover", {
      username: "nobody_here",
      recoveryCode: a.recoveryCode,
      newPasswordHash: ph("x"),
    });
    expect(unknown.status).toBe(401);
    // the account is untouched
    expect((await login(a.user.username, a.passwordHash)).status).toBe(200);
  });

  it("counts wrong recovery codes toward the login limit", async () => {
    const a = await signup();
    const wrong = { username: a.user.username, recoveryCode: "AAAAA-AAAAA-AAAAA-AAAAA", newPasswordHash: ph("x") };
    for (let i = 0; i < 10; i++) expect((await post("/v1/recover", wrong)).status).toBe(401);
    expect((await post("/v1/recover", wrong)).status).toBe(429);
    // the real code is locked out too until the window passes
    const real = { ...wrong, recoveryCode: a.recoveryCode };
    expect((await post("/v1/recover", real)).status).toBe(429);
  });

  it("changes the password, revokes other sessions and issues a new one", async () => {
    const a = await signup();
    const t2 = (await body(await login(a.user.username, a.passwordHash))).token;
    const wrong = await post("/v1/password", { oldHash: ph("bad"), newHash: ph("n2") }, t2);
    expect(wrong.status).toBe(401);
    const pc = await body(await post("/v1/password", { oldHash: a.passwordHash, newHash: ph("n2") }, t2));
    expect((await api("/v1/me", bearer(a.token))).status).toBe(401); // other sessions revoked
    expect((await api("/v1/me", bearer(t2))).status).toBe(401); // the calling one too: replaced
    expect((await api("/v1/me", bearer(pc.token))).status).toBe(200);
    expect((await login(a.user.username, ph("n2"))).status).toBe(200);
    expect((await login(a.user.username, a.passwordHash)).status).toBe(401);
    expect((await post("/v1/password", { oldHash: ph("n2"), newHash: "short" }, pc.token)).status).toBe(400);
    expect((await post("/v1/password", { oldHash: ph("n2"), newHash: ph("n3") })).status).toBe(401);
  });

  it("regenerates the recovery code after checking the password", async () => {
    const a = await signup();
    expect((await post("/v1/recovery-code", { passwordHash: ph("bad") }, a.token)).status).toBe(401);
    const rc = await body(await post("/v1/recovery-code", { passwordHash: a.passwordHash }, a.token));
    expect(rc.recoveryCode).toMatch(/^[A-Z2-7]{5}(-[A-Z2-7]{5}){3}$/);
    expect(rc.recoveryCode).not.toBe(a.recoveryCode);
    const old = await post("/v1/recover", {
      username: a.user.username,
      recoveryCode: a.recoveryCode,
      newPasswordHash: ph("q"),
    });
    expect(old.status).toBe(401);
    const fresh = await post("/v1/recover", {
      username: a.user.username,
      recoveryCode: rc.recoveryCode,
      newPasswordHash: ph("q"),
    });
    expect(fresh.status).toBe(200);
  });

  it("deletes an account and frees the username", async () => {
    const a = await signup();
    const other = await signup();
    expect((await del("/v1/me", { passwordHash: ph("wrong") }, a.token)).status).toBe(401);
    expect((await api("/v1/me", bearer(a.token))).status).toBe(200);
    expect((await del("/v1/me", { passwordHash: a.passwordHash }, a.token)).status).toBe(200);
    expect((await api("/v1/me", bearer(a.token))).status).toBe(401);
    expect((await login(a.user.username, a.passwordHash)).status).toBe(401);
    expect((await api("/v1/me", bearer(other.token))).status).toBe(200); // others untouched
    const again = await post("/v1/signup", { username: a.user.username, passwordHash: ph("q") });
    expect(again.status).toBe(200);
    expect((await body(again)).user.id).not.toBe(a.user.id);
  });

  it("revokeSessions returns the revoked hashes and can spare one", async () => {
    const a = await signup();
    await login(a.user.username, a.passwordHash);
    await runInDurableObject(hub(), async (h, state) => {
      const sessionsOf = () =>
        state.storage.sql
          .exec("SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY token_hash", a.user.id)
          .toArray()
          .map((r) => r.token_hash as string);
      const all = sessionsOf();
      expect(all.length).toBe(2);
      const revoked = h.store.revokeSessions(a.user.id, all[0]);
      expect(revoked).toEqual([all[1]]);
      expect(sessionsOf()).toEqual([all[0]]);
    });
  });
});
