import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { Hub } from "../src/hub";

let counter = 0;
let ipCounter = 0;

function randomIp(): string {
  ipCounter++;
  return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

/** Fetches through the Worker. Sets a random CF-Connecting-IP unless one is given. */
export function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("CF-Connecting-IP")) headers.set("CF-Connecting-IP", randomIp());
  return exports.default.fetch(new Request(`http://porchlight.test${path}`, { ...init, headers }));
}

/** A unique, valid username. */
export function uname(): string {
  counter++;
  return `u${Date.now().toString(36)}${counter.toString(36)}`.slice(0, 20);
}

/** A deterministic valid passwordHash (base64 of 32 bytes derived from the seed). */
export function ph(seed: string): string {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < seed.length; i++) bytes[i % 32] = (bytes[i % 32] * 31 + seed.charCodeAt(i)) & 255;
  bytes[31] = seed.length;
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function bearer(token: string): { headers: Record<string, string> } {
  return { headers: { Authorization: `Bearer ${token}` } };
}

function withBody(method: string, body: unknown, token?: string, extra: Record<string, string> = {}): RequestInit {
  return {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

export const post = (path: string, body?: unknown, token?: string, extra?: Record<string, string>) =>
  api(path, withBody("POST", body, token, extra));
export const put = (path: string, body?: unknown, token?: string) =>
  api(path, withBody("PUT", body, token));
export const del = (path: string, body?: unknown, token?: string) =>
  api(path, withBody("DELETE", body, token));

export interface SignedUp {
  token: string;
  user: { id: string; username: string; displayName: string };
  recoveryCode: string;
  passwordHash: string;
}

export async function signup(username: string = uname()): Promise<SignedUp> {
  const passwordHash = ph("pw-" + username.toLowerCase());
  const r = await post("/v1/signup", { username, passwordHash });
  if (r.status !== 200) throw new Error(`signup failed: ${r.status} ${await r.text()}`);
  const b = (await r.json()) as Omit<SignedUp, "passwordHash">;
  return { ...b, passwordHash };
}

export function login(username: string, passwordHash: string, deviceName?: string): Promise<Response> {
  return post("/v1/login", { username, passwordHash, deviceName });
}

export function hub(): DurableObjectStub<Hub> {
  return env.HUB.get(env.HUB.idFromName("hub"));
}

/** Replaces the Hub clock. Pass the absolute time in ms. */
export async function setClock(ms: number): Promise<void> {
  await runInDurableObject(hub(), (h: Hub) => {
    h.clock = () => ms;
  });
}

/** Restores the real clock. */
export async function resetClock(): Promise<void> {
  await runInDurableObject(hub(), (h: Hub) => {
    h.clock = Date.now;
  });
}
