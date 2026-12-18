import { HttpError } from "./util";

export interface Hello {
  t: "hello";
  v: number;
  deviceId: string;
  state: "active" | "idle";
  app: string | null;
  idleSeconds: number;
  /** Optional: how long the app has already been in front, so a reconnect keeps its timer. */
  appSeconds?: number;
}
export interface Update {
  t: "update";
  state: "active" | "idle";
  app: string | null;
  idleSeconds: number;
}
export interface Bye {
  t: "bye";
}
export type ClientMsg = Hello | Update | Bye;

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
}

export interface PresenceView extends PublicUser {
  state: "online" | "idle" | "offline";
  app: string | null;
  appSince: number | null;
  idleSince: number | null;
  lastSeen: number | null;
}

export type ServerMsg =
  | { t: "snapshot"; now: number; people: PresenceView[] }
  | { t: "presence"; now: number; p: PresenceView }
  | { t: "refresh" }
  | { t: "error"; code: string };

/** Longest frame accepted: a hello with a 64-char app name is far smaller. */
export const MAX_MESSAGE_CHARS = 4096;
const DEVICE_ID_MAX = 64;

function invalid(): never {
  throw new HttpError(400, "invalid_message");
}

function presenceFields(m: Record<string, unknown>) {
  if (m.state !== "active" && m.state !== "idle") invalid();
  if (m.app !== null && typeof m.app !== "string") invalid();
  if (typeof m.idleSeconds !== "number" || !Number.isFinite(m.idleSeconds) || m.idleSeconds < 0) {
    invalid();
  }
  return { state: m.state as "active" | "idle", app: m.app as string | null, idleSeconds: m.idleSeconds };
}

export function parseClientMsg(text: string): ClientMsg {
  if (typeof text !== "string" || text.length > MAX_MESSAGE_CHARS) invalid();
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    invalid();
  }
  if (m === null || typeof m !== "object" || Array.isArray(m)) invalid();
  const o = m as Record<string, unknown>;
  switch (o.t) {
    case "hello": {
      if (typeof o.v !== "number") invalid();
      if (typeof o.deviceId !== "string" || o.deviceId.length < 1 || o.deviceId.length > DEVICE_ID_MAX) {
        invalid();
      }
      const hello: Hello = { t: "hello", v: o.v as number, deviceId: o.deviceId, ...presenceFields(o) };
      if (o.appSeconds !== undefined) {
        if (typeof o.appSeconds !== "number" || !Number.isFinite(o.appSeconds) || o.appSeconds < 0) invalid();
        hello.appSeconds = o.appSeconds;
      }
      return hello;
    }
    case "update":
      return { t: "update", ...presenceFields(o) };
    case "bye":
      return { t: "bye" };
  }
  return invalid();
}
