import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { Hub } from "../src/hub";
import { hub, ph, post, resetClock, setClock, signup } from "./helpers";
import { befriend, connect, hello, quiet } from "./ws-helpers";

const T = Date.now();
afterEach(resetClock);

async function pair() {
  const [a, b] = [await signup(), await signup()];
  await befriend(a, b);
  return { a, b };
}

async function at(ms: number) {
  await setClock(ms);
  await runDurableObjectAlarm(hub());
}

describe("revoked sessions lose their sockets", () => {
  it("logout closes that session's sockets", async () => {
    const { a, b } = await pair();
    const A = await hello(a, { app: "VS Code" });
    await post("/v1/logout", {}, a.token);
    expect(await A.closed).toBe(4001);
    expect(b.token).toBeTruthy();
  });

  it("logout takes the user offline at once, without the grace period", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    const A = await hello(a, { app: "VS Code" });
    await B.next();
    await setClock(T + 2_000);
    await post("/v1/logout", {}, a.token);
    expect(await A.closed).toBe(4001);
    expect(await B.next()).toMatchObject({ t: "presence", p: { id: a.user.id, state: "offline", lastSeen: T + 2_000 } });
  });

  it("a password change closes sockets whose session row is already gone", async () => {
    const { a, b } = await pair();
    const B = await hello(b);
    const A = await hello(a, { app: "Figma" });
    await B.next();
    // a token whose session was deleted without closing its socket (the old logout bug)
    await runInDurableObject(hub(), (h: Hub, st) => {
      for (const ws of st.getWebSockets(a.user.id)) {
        const att = ws.deserializeAttachment() as { tokenHash: string };
        h.store.deleteSession(att.tokenHash);
      }
    });
    const login = await post("/v1/login", { username: a.user.username, passwordHash: a.passwordHash });
    const { token } = (await login.json()) as { token: string };
    const ch = await post("/v1/password", { oldHash: a.passwordHash, newHash: ph("another") }, token);
    expect(ch.status).toBe(200);
    expect(await A.closed).toBe(4001);
  });
});

describe("a socket that was closed but not yet acknowledged", () => {
  it("does not count as presence, so grace expiry still goes offline", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    await hello(a, { app: "VS Code" });
    await B.next();
    // The state a dead peer leaves behind: closed by the server (clean) yet still listed.
    await runInDurableObject(hub(), (h: Hub, st) => {
      const [ws] = st.getWebSockets(a.user.id);
      const att = ws.deserializeAttachment() as any;
      att.clean = true;
      ws.serializeAttachment(att);
      h.store.addPendingOffline(a.user.id, T + 60_000, T);
      expect(h.mergedOf(a.user.id)).toBeNull();
    });
    await at(T + 61_000);
    expect(await B.next()).toMatchObject({ p: { id: a.user.id, state: "offline", lastSeen: T } });
  });

  it("is left out of a new viewer's snapshot", async () => {
    const { a, b } = await pair();
    await hello(a, { app: "VS Code" });
    await runInDurableObject(hub(), (h: Hub, st) => {
      const [ws] = st.getWebSockets(a.user.id);
      const att = ws.deserializeAttachment() as any;
      att.clean = true;
      ws.serializeAttachment(att);
    });
    const B = await hello(b);
    expect(B.first.people.find((p: any) => p.id === a.user.id).state).toBe("offline");
  });
});

describe("one device, two sockets", () => {
  it("a reconnect supersedes the old socket and keeps the app timer", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    const old = await hello(a, { app: "VS Code", deviceId: "mbp" });
    const first = await B.next();
    await setClock(T + 5_000);
    const fresh = await hello(a, { app: "VS Code", deviceId: "mbp" });
    expect(await old.closed).toBe(4003);
    await quiet();
    expect(B.pending()).toBe(0); // friends saw nothing: same app, same timer
    expect(fresh.first.t).toBe("snapshot");
    expect(first.p.appSince).toBe(T);
  });

  it("a bye on the new socket takes the user offline even if the old one never closed", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    await hello(a, { app: "VS Code", deviceId: "mbp" });
    await B.next();
    await setClock(T + 1_000);
    const fresh = await hello(a, { app: "Figma", deviceId: "mbp" });
    expect((await B.next()).p).toMatchObject({ state: "online", app: "Figma" });
    await setClock(T + 2_000);
    fresh.send({ t: "bye" });
    expect(await B.next()).toMatchObject({ p: { state: "offline", app: null, lastSeen: T + 2_000 } });
  });

  it("a different device on the same account is not superseded", async () => {
    const { a } = await pair();
    const one = await hello(a, { app: "VS Code", deviceId: "laptop" });
    await hello(a, { app: "Chrome", deviceId: "desktop" });
    await quiet();
    expect(one.ws.readyState).toBe(1);
  });
});

describe("hello can carry how long the app has been in front", () => {
  it("restores the app timer after a drop longer than a reconnect", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    const A = await hello(a, { app: "VS Code" });
    await B.next();
    A.ws.close(1001);
    await A.closed;
    await quiet();
    await setClock(T + 10_000);
    await hello(a, { app: "VS Code", appSeconds: 7_200 });
    const p = (await B.next()).p;
    expect(p).toMatchObject({ state: "online", app: "VS Code", appSince: T + 10_000 - 7_200_000 });
  });

  it("ignores a nonsense appSeconds", async () => {
    const { a } = await pair();
    await setClock(T);
    const c = await connect(a.token);
    c.send({ t: "hello", v: 1, deviceId: "d", state: "active", app: "X", idleSeconds: 0, appSeconds: -5 });
    expect((await c.next()).t).toBe("error");
  });
});

describe("abuse limits", () => {
  it("keeps at most five sockets per user, closing the oldest", async () => {
    const { a } = await pair();
    const conns = [];
    for (let i = 0; i < 6; i++) conns.push(await connect(a.token));
    expect(await conns[0].closed).toBe(4004);
    for (const c of conns.slice(1)) expect(c.ws.readyState).toBe(1);
  });

  it("closes a socket that never says hello", async () => {
    const { a } = await pair();
    await setClock(T);
    const c = await connect(a.token);
    await at(T + 61_000);
    expect(await c.closed).toBe(4005);
  });

  it("drops a flood of updates instead of fanning each one out", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    const A = await hello(a, { app: "x0" });
    await B.next();
    for (let i = 1; i <= 200; i++) A.send({ t: "update", state: "active", app: `x${i}`, idleSeconds: 0 });
    await quiet(400);
    expect(B.pending()).toBeLessThan(40);
  });
});
