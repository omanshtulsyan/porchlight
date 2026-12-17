import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerMsg } from "../src/protocol";
import { post, put, signup, type SignedUp } from "./helpers";

interface Conn {
  ws: WebSocket;
  next(): Promise<any>;
  send(obj: unknown): void;
  /** Frames received and not yet consumed by next(). */
  pending(): number;
  closed: Promise<number>;
}

const open: WebSocket[] = [];
afterEach(() => {
  for (const ws of open.splice(0)) {
    try {
      ws.close();
    } catch {
      // already closed
    }
  }
});

async function connect(token: string): Promise<Conn> {
  const res = await exports.default.fetch(
    new Request("https://p.test/ws", {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
    }),
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  open.push(ws);
  const queue: ServerMsg[] = [];
  const waiters: ((m: ServerMsg) => void)[] = [];
  ws.addEventListener("message", (e) => {
    if (e.data === "pong") return; // auto-response, not a protocol frame
    const m = JSON.parse(e.data as string) as ServerMsg;
    const w = waiters.shift();
    if (w) w(m);
    else queue.push(m);
  });
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener("close", (e) => {
      resolve(e.code);
      try {
        ws.close();
      } catch {
        // already closed
      }
    }),
  );
  return {
    ws,
    closed,
    pending: () => queue.length,
    send: (obj) => ws.send(JSON.stringify(obj)),
    next: () =>
      new Promise((resolve, reject) => {
        const m = queue.shift();
        if (m) return resolve(m);
        const t = setTimeout(() => reject(new Error("timed out waiting for a frame")), 3000);
        waiters.push((msg) => {
          clearTimeout(t);
          resolve(msg);
        });
      }),
  };
}

let devices = 0;
async function hello(u: SignedUp, o: Partial<{ app: string | null; state: string; idleSeconds: number; deviceId: string }> = {}) {
  const c = await connect(u.token);
  c.send({
    t: "hello",
    v: 1,
    deviceId: o.deviceId ?? `dev-${++devices}`,
    state: o.state ?? "active",
    app: o.app ?? null,
    idleSeconds: o.idleSeconds ?? 0,
  });
  return { ...c, first: await c.next() };
}

async function befriend(a: SignedUp, b: SignedUp) {
  await post("/v1/friends/requests", { username: b.user.username }, a.token);
  const r = await post("/v1/friends/requests", { username: a.user.username }, b.token);
  expect(await r.json()).toMatchObject({ status: "accepted" });
}

const quiet = (ms = 150) => new Promise((r) => setTimeout(r, ms));

describe("upgrade and handshake", () => {
  it("rejects an upgrade without a token", async () => {
    const r = await exports.default.fetch(new Request("https://p.test/ws", { headers: { Upgrade: "websocket" } }));
    expect(r.status).toBe(401);
  });

  it("requires the Upgrade header", async () => {
    const a = await signup();
    const r = await exports.default.fetch(
      new Request("https://p.test/ws", { headers: { Authorization: `Bearer ${a.token}` } }),
    );
    expect(r.status).toBe(426);
  });

  it("answers ping with pong without a hello", async () => {
    const a = await signup();
    const c = await connect(a.token);
    c.ws.send("ping");
    const m = await new Promise((resolve) =>
      c.ws.addEventListener("message", (e) => resolve(e.data), { once: true }),
    );
    expect(m).toBe("pong");
  });

  it("closes with 4000 on another protocol version", async () => {
    const a = await signup();
    const x = await connect(a.token);
    x.send({ t: "hello", v: 2, deviceId: "d", state: "active", app: null, idleSeconds: 0 });
    expect(await x.next()).toEqual({ t: "error", code: "upgrade_required" });
    expect(await x.closed).toBe(4000);
  });

  it("wants a hello before an update", async () => {
    const a = await signup();
    const y = await connect(a.token);
    y.send({ t: "update", state: "active", app: null, idleSeconds: 0 });
    expect(await y.next()).toEqual({ t: "error", code: "hello_required" });
  });

  it("reports an invalid message and stays open", async () => {
    const a = await signup();
    const y = await connect(a.token);
    y.ws.send("{not json");
    expect(await y.next()).toEqual({ t: "error", code: "invalid_message" });
    y.send({ t: "hello", v: 1, deviceId: "d", state: "active", app: null, idleSeconds: 0 });
    expect(await y.next()).toMatchObject({ t: "snapshot" });
  });
});

describe("presence fan-out", () => {
  it("sends a snapshot first and then live presence to a friend", async () => {
    const [a, b] = [await signup(), await signup()];
    await befriend(a, b);
    const B = await hello(b);
    expect(B.first).toMatchObject({
      t: "snapshot",
      people: [{ id: a.user.id, state: "offline", lastSeen: null }],
    });
    const A = await hello(a, { app: "VS Code", idleSeconds: 2 });
    expect(A.first).toMatchObject({ t: "snapshot", people: [{ id: b.user.id, state: "online", app: null }] });
    expect(await B.next()).toMatchObject({ t: "presence", p: { id: a.user.id, state: "online", app: "VS Code" } });
  });

  it("shows idle without the app and with idleSince on the server clock", async () => {
    const [a, b] = [await signup(), await signup()];
    await befriend(a, b);
    const B = await hello(b);
    const A = await hello(a, { app: "VS Code" });
    await B.next();
    A.send({ t: "update", state: "idle", app: "Chrome", idleSeconds: 400 });
    const msg = await B.next();
    const p = msg.p;
    expect(msg.now).toBeGreaterThan(0);
    expect(p.state).toBe("idle");
    expect(p.app).toBeNull();
    expect(Math.abs(p.idleSince - (Date.now() - 400_000))).toBeLessThan(5_000);
  });

  it("applies visibility changes to the viewer immediately", async () => {
    const [a, b] = [await signup(), await signup()];
    await befriend(a, b);
    const B = await hello(b);
    await hello(a, { app: "VS Code" });
    await B.next();

    await put(`/v1/visibility/${b.user.id}`, { level: "status" }, a.token);
    expect((await B.next()).p).toMatchObject({ state: "online", app: null, appSince: null });
    await put(`/v1/visibility/${b.user.id}`, { level: "hidden" }, a.token);
    expect((await B.next()).p).toMatchObject({ state: "offline", lastSeen: null, app: null });
    await put(`/v1/visibility/${b.user.id}`, { level: "full" }, a.token);
    expect((await B.next()).p).toMatchObject({ state: "online", app: "VS Code" });
  });

  it("does not send a status-only viewer the app, even on updates", async () => {
    const [a, b] = [await signup(), await signup()];
    await befriend(a, b);
    await put(`/v1/visibility/${b.user.id}`, { level: "status" }, a.token);
    const B = await hello(b);
    const A = await hello(a, { app: "VS Code" });
    expect((await B.next()).p).toMatchObject({ state: "online", app: null });
    A.send({ t: "update", state: "active", app: "Chrome", idleSeconds: 0 });
    A.send({ t: "update", state: "idle", app: "Chrome", idleSeconds: 300 });
    expect((await B.next()).p).toMatchObject({ state: "idle", app: null });
    expect(B.pending()).toBe(0); // the Chrome switch changed nothing b may see
  });

  it("looks offline while invisible and sends nothing for updates", async () => {
    const [a, b] = [await signup(), await signup()];
    await befriend(a, b);
    const B = await hello(b);
    const A = await hello(a, { app: "VS Code" });
    await B.next();

    const before = Date.now();
    await put("/v1/settings", { invisible: true }, a.token);
    const off = (await B.next()).p;
    expect(off).toMatchObject({ state: "offline", app: null });
    expect(off.lastSeen).toBeGreaterThanOrEqual(before - 1);
    expect(off.lastSeen).toBeLessThanOrEqual(Date.now());

    A.send({ t: "update", state: "active", app: "Figma", idleSeconds: 0 });
    await put("/v1/settings", { invisible: false }, a.token);
    // the very next frame is the reveal, so the update in between sent nothing
    expect((await B.next()).p).toMatchObject({ state: "online", app: "Figma" });
  });

  it("merges two devices: online from the active one, idle only when both idle", async () => {
    const [a, b] = [await signup(), await signup()];
    await befriend(a, b);
    const B = await hello(b);
    const d1 = await hello(a, { deviceId: "d1", app: "VS Code" });
    await B.next();
    const d2 = await hello(a, { deviceId: "d2", state: "idle", app: "Spotify", idleSeconds: 900 });
    // d2's hello does not change what b sees, so b gets nothing for it
    d1.send({ t: "update", state: "idle", app: "VS Code", idleSeconds: 30 });
    const p = (await B.next()).p;
    expect(p.state).toBe("idle");
    expect(p.app).toBeNull();
    expect(Math.abs(p.idleSince - (Date.now() - 30_000))).toBeLessThan(5_000);
    d2.send({ t: "update", state: "active", app: "Spotify", idleSeconds: 0 });
    expect((await B.next()).p).toMatchObject({ state: "online", app: "Spotify" });
  });

  it("shows online with the active device's app while another is idle", async () => {
    const [a, b] = [await signup(), await signup()];
    await befriend(a, b);
    const B = await hello(b);
    await hello(a, { deviceId: "d1", app: "VS Code" });
    expect((await B.next()).p).toMatchObject({ state: "online", app: "VS Code" });
    await hello(a, { deviceId: "d2", state: "idle", app: "Spotify", idleSeconds: 900 });
    await quiet();
    expect(B.pending()).toBe(0);
  });

  it("keeps strangers out: empty snapshot, no presence", async () => {
    const [a, b, c] = [await signup(), await signup(), await signup()];
    await befriend(a, b);
    const C = await hello(c);
    expect(C.first).toMatchObject({ t: "snapshot", people: [] });
    const A = await hello(a, { app: "VS Code" });
    A.send({ t: "update", state: "active", app: "Chrome", idleSeconds: 0 });
    await quiet();
    expect(C.pending()).toBe(0);
  });
});

describe("graph changes", () => {
  it("sends refresh and a new snapshot to both sides", async () => {
    const [a, c] = [await signup(), await signup()];
    const A = await hello(a, { app: "VS Code" });
    const C = await hello(c);

    await post("/v1/friends/requests", { username: c.user.username }, a.token);
    for (const side of [A, C]) {
      expect(await side.next()).toEqual({ t: "refresh" });
      expect(await side.next()).toMatchObject({ t: "snapshot", people: [] });
    }

    await post("/v1/friends/requests", { username: a.user.username }, c.token); // accepts
    for (const [side, other] of [[A, c], [C, a]] as const) {
      expect(await side.next()).toEqual({ t: "refresh" });
      expect(await side.next()).toMatchObject({
        t: "snapshot",
        people: [{ id: other.user.id }],
      });
    }
  });
});

describe("session revocation", () => {
  it("closes the old sockets with 4001 when the password changes", async () => {
    const a = await signup();
    const A = await hello(a);
    const r = await post("/v1/password", { oldHash: a.passwordHash, newHash: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" }, a.token);
    expect(r.status).toBe(200);
    expect(await A.closed).toBe(4001);
  });
});
