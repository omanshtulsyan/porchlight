import { exports } from "cloudflare:workers";
import { afterEach, expect } from "vitest";
import type { ServerMsg } from "../src/protocol";
import { post, type SignedUp } from "./helpers";

export interface Conn {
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

export async function connect(token: string): Promise<Conn> {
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
export async function hello(u: SignedUp, o: Partial<{ app: string | null; state: string; idleSeconds: number; deviceId: string; appSeconds: number }> = {}) {
  const c = await connect(u.token);
  c.send({
    t: "hello",
    v: 1,
    deviceId: o.deviceId ?? `dev-${++devices}`,
    state: o.state ?? "active",
    app: o.app ?? null,
    idleSeconds: o.idleSeconds ?? 0,
    ...(o.appSeconds === undefined ? {} : { appSeconds: o.appSeconds }),
  });
  return { ...c, first: await c.next() };
}

export async function befriend(a: SignedUp, b: SignedUp) {
  await post("/v1/friends/requests", { username: b.user.username }, a.token);
  const r = await post("/v1/friends/requests", { username: a.user.username }, b.token);
  expect(await r.json()).toMatchObject({ status: "accepted" });
}

export const quiet = (ms = 150) => new Promise((r) => setTimeout(r, ms));

