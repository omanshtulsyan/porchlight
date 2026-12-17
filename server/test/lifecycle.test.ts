import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { Hub } from "../src/hub";
import { hub, put, resetClock, setClock, signup } from "./helpers";
import { befriend, hello, quiet } from "./ws-helpers";

const T = Date.now();
afterEach(resetClock);

async function pair() {
  const [a, b] = [await signup(), await signup()];
  await befriend(a, b);
  return { a, b };
}

function pendingCount(st: DurableObjectState, userId: string): number {
  return st.storage.sql.exec("SELECT COUNT(*) AS n FROM pending_offline WHERE user_id = ?", userId).one().n as number;
}

async function at(ms: number) {
  await setClock(ms);
  await runDurableObjectAlarm(hub());
}

describe("offline lifecycle", () => {
  it("goes offline at once after a clean bye and writes last_seen", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    const A = await hello(a, { app: "VS Code" });
    await B.next();
    await setClock(T + 5_000);
    A.send({ t: "bye" });
    expect(await B.next()).toMatchObject({
      t: "presence",
      p: { id: a.user.id, state: "offline", app: null, lastSeen: T + 5_000 },
    });
    expect(await A.closed).toBe(1000);
    const row = await runInDurableObject(hub(), (h: Hub, st) => ({
      lastSeen: h.store.userById(a.user.id)!.last_seen,
      pending: pendingCount(st, a.user.id),
    }));
    expect(row).toEqual({ lastSeen: T + 5_000, pending: 0 });
  });

  it("keeps a user online while another device stays connected after a bye", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    const A1 = await hello(a, { app: "VS Code", deviceId: "laptop" });
    await B.next();
    await setClock(T + 1_000);
    await hello(a, { app: "Chrome", deviceId: "desktop" });
    expect((await B.next()).p).toMatchObject({ state: "online", app: "Chrome" });
    await setClock(T + 2_000);
    A1.send({ t: "bye" });
    await A1.closed;
    await quiet();
    expect(B.pending()).toBe(0); // still online, the app did not change
    const row = await runInDurableObject(hub(), (h: Hub) => h.store.userById(a.user.id)!.last_seen);
    expect(row).toBeNull();
  });

  it("waits out the grace period after an unclean close", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    const A = await hello(a, { app: "VS Code" });
    await B.next();

    A.ws.close(1001);
    await A.closed;
    await quiet();
    await at(T + 59_000);
    expect(B.pending()).toBe(0);
    await at(T + 61_000);
    expect(await B.next()).toMatchObject({ t: "presence", p: { id: a.user.id, state: "offline", lastSeen: T } });
  });

  it("hides a reconnect within the grace period and drops the pending row", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    const A = await hello(a, { app: "VS Code" });
    await B.next();
    A.ws.close(1001);
    await A.closed;
    await quiet();
    const pendingBefore = await runInDurableObject(hub(), (_h: Hub, st) => pendingCount(st, a.user.id));
    expect(pendingBefore).toBe(1);

    await setClock(T + 30_000);
    await hello(a, { app: "VS Code" });
    await at(T + 90_000);
    await quiet();
    while (B.pending() > 0) expect((await B.next()).p.state).not.toBe("offline");
    const row = await runInDurableObject(hub(), (h: Hub, st) => ({
      pending: pendingCount(st, a.user.id),
      lastSeen: h.store.userById(a.user.id)!.last_seen,
    }));
    expect(row).toEqual({ pending: 0, lastSeen: null });
  });

  it("closes a connection that went silent for more than 200 s, then grace, then offline", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    const A = await hello(a, { app: "VS Code" });
    await B.next();

    // b keeps talking (its own sweep clock stays fresh); a does not.
    await setClock(T + 150_000);
    B.send({ t: "update", state: "active", app: null, idleSeconds: 0 });
    await quiet();
    await runDurableObjectAlarm(hub());
    expect(B.pending()).toBe(0);

    await at(T + 201_000);
    expect(await A.closed).toBe(4002);
    expect(B.pending()).toBe(0); // grace has started, nothing broadcast yet
    await at(T + 201_000 + 61_000);
    expect(await B.next()).toMatchObject({ p: { id: a.user.id, state: "offline", lastSeen: T + 201_000 } });
  });

  it("does not sweep a connection that sent a message recently", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    const A = await hello(a, { app: "VS Code" });
    await B.next();
    await setClock(T + 150_000);
    A.send({ t: "update", state: "active", app: "VS Code", idleSeconds: 0 });
    await quiet();
    await at(T + 250_000);
    await at(T + 311_000);
    expect(B.pending()).toBe(0);
  });
});

describe("hibernation", () => {
  it("rebuilds presence from the socket attachments", async () => {
    const { a, b } = await pair();
    await setClock(T);
    await hello(a, { app: "VS Code" });
    await runInDurableObject(hub(), async (h: Hub) => {
      h.dropMemory();
      await h.restore();
    });
    const B = await hello(b);
    expect(B.first).toMatchObject({
      t: "snapshot",
      people: [{ id: a.user.id, state: "online", app: "VS Code" }],
    });
  });

  it("keeps pending offline deadlines across a restart", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    const A = await hello(a, { app: "VS Code" });
    await B.next();
    A.ws.close(1001);
    await A.closed;
    await quiet();
    await runInDurableObject(hub(), async (h: Hub) => {
      h.dropMemory();
      await h.restore();
    });
    await at(T + 61_000);
    expect(await B.next()).toMatchObject({ p: { id: a.user.id, state: "offline", lastSeen: T } });
  });
});

describe("invisible", () => {
  it("never shows a real disconnect time while invisible", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    const A = await hello(a, { app: "VS Code" });
    await B.next();
    await setClock(T + 1_000);
    await put("/v1/settings", { invisible: true }, a.token);
    expect((await B.next()).p).toMatchObject({ state: "offline", lastSeen: T + 1_000 });

    await setClock(T + 9_000);
    A.send({ t: "bye" });
    await A.closed;
    await quiet();
    while (B.pending() > 0) expect((await B.next()).p).toMatchObject({ state: "offline", lastSeen: T + 1_000 });
    const real = await runInDurableObject(hub(), (h: Hub) => h.store.userById(a.user.id)!.last_seen);
    expect(real).toBe(T + 9_000);
  });
});

describe("promise guard", () => {
  it("has no column that could hold app, state or idle data", async () => {
    await signup();
    const cols = await runInDurableObject(hub(), (_h: Hub, st) => {
      const sql = st.storage.sql;
      const out: string[] = [];
      for (const t of sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray()) {
        const name = String(t.name);
        if (name.startsWith("_cf_") || name.startsWith("sqlite_")) continue;
        for (const c of sql.exec(`SELECT name FROM pragma_table_info('${name}')`).toArray()) {
          out.push(`${name}.${c.name}`);
        }
      }
      return out;
    });
    expect(cols.length).toBeGreaterThan(10);
    expect(cols.filter((c) => /\.(app|state|idle)/i.test(c))).toEqual([]);
  });
});

describe("alarm scheduling", () => {
  it("sets no alarm once no sockets and no pending rows remain", async () => {
    const { a } = await pair();
    await at(T + 3_600_000); // drain whatever earlier tests left behind
    await setClock(T);
    const A = await hello(a);
    expect(await runInDurableObject(hub(), (_h: Hub, st) => st.storage.getAlarm())).not.toBeNull();
    A.send({ t: "bye" });
    await A.closed;
    await quiet();
    await at(T + 61_000);
    expect(await runInDurableObject(hub(), (_h: Hub, st) => st.storage.getAlarm())).toBeNull();
  });
});

const alarmAt = () => runInDurableObject(hub(), (_h: Hub, st) => st.storage.getAlarm());

describe("alarm sliding", () => {
  it("does not push the stale sweep back when other sockets connect or disconnect", async () => {
    const { a, b } = await pair();
    await at(T + 3_600_000); // drain leftovers
    await setClock(T);
    await hello(a);
    await quiet();
    const first = await alarmAt();
    expect(first).toBeLessThanOrEqual(T + 60_000);

    await setClock(T + 50_000);
    const B = await hello(b);
    await quiet();
    expect(await alarmAt()).toBeLessThanOrEqual(T + 60_000);

    B.ws.close(1001);
    await B.closed;
    await quiet();
    expect(await alarmAt()).toBeLessThanOrEqual(T + 60_000);

    await runInDurableObject(hub(), async (h: Hub) => {
      h.dropMemory();
      await h.restore();
    });
    expect(await alarmAt()).toBeLessThanOrEqual(T + 60_000);
  });
});

describe("expiry leaks nothing to viewers who may not see it", () => {
  for (const mode of ["hidden", "invisible"] as const) {
    it(`sends no frame at grace expiry for ${mode}`, async () => {
      const { a, b } = await pair();
      await setClock(T);
      const B = await hello(b);
      const A = await hello(a, { app: "VS Code" });
      await B.next();
      if (mode === "hidden") await put(`/v1/visibility/${b.user.id}`, { level: "hidden" }, a.token);
      else await put("/v1/settings", { invisible: true }, a.token);
      await quiet();
      while (B.pending() > 0) await B.next();

      A.ws.close(1001);
      await A.closed;
      await quiet();
      await at(T + 61_000);
      await quiet();
      expect(B.pending()).toBe(0);
    });
  }
});

describe("late close after a stale sweep", () => {
  it("is ignored: no second pending row, no second offline frame", async () => {
    const { a, b } = await pair();
    await setClock(T);
    const B = await hello(b);
    const A = await hello(a, { app: "VS Code" });
    await B.next();
    let held: WebSocket | undefined;
    await runInDurableObject(hub(), (_h: Hub, st) => {
      held = st.getWebSockets(a.user.id)[0];
    });

    await setClock(T + 150_000);
    B.send({ t: "update", state: "active", app: null, idleSeconds: 0 });
    await quiet();
    await at(T + 201_000);
    expect(await A.closed).toBe(4002);
    await at(T + 201_000 + 61_000);
    expect(await B.next()).toMatchObject({ p: { id: a.user.id, state: "offline", lastSeen: T + 201_000 } });

    await setClock(T + 400_000);
    const out = await runInDurableObject(hub(), async (h: Hub, st) => {
      if (held) await h.webSocketClose(held, 1006);
      return { had: !!held, pending: pendingCount(st, a.user.id), lastSeen: h.store.userById(a.user.id)!.last_seen };
    });
    await quiet();
    expect(out.had).toBe(true);
    expect(out.pending).toBe(0);
    expect(out.lastSeen).toBe(T + 201_000);
    expect(B.pending()).toBe(0);
  });
});
